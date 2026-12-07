import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const directory = join(root, "native/libtorrent");
const cache = join(root, ".cache/libtorrent");
const source = join(cache, "source");
const buildDirectory = join(cache, `${process.platform}-${process.arch}`);
const runtime = join(root, "runtime");
const output = join(runtime, "tofu-libtorrent.node");
const manifestPath = join(runtime, "tofu-libtorrent.manifest.json");
const version = "2.1.2";
const revision = "6da363d2994f17c0b3c0450d124cf73a31a73847";
const headersVersion = "22.16.0";
const headersHash = "a60e5a543fab5e5105525948c596d4974c617f39606cef76eb94c3bf1df9a06c";
const licenseHash = "1ae62e2015784ba438db7b04ebd33f3c4ff3efdb824c111c4ececd99945fd52d";
const signingIdentity = process.env.ELECTROBUN_DEVELOPER_ID?.trim() || "-";
const sourceFiles = /\.(?:cc|h|json|txt|map)$/u;

if (!(
  ["darwin", "linux", "win32"].includes(process.platform) && ["arm64", "x64"].includes(process.arch)
)) {
  throw new Error(`The native torrent build does not support ${process.platform}/${process.arch}`);
}
if (!(Bun.which("cmake") && Bun.which("git"))) {
  throw new Error(
    "The native torrent build requires CMake, Git, a C++ compiler, Boost.JSON and OpenSSL development files",
  );
}
await Promise.all([mkdir(cache, { recursive: true }), mkdir(runtime, { recursive: true })]);

async function verifiedDownload(url: string, destination: string, expectedHash: string) {
  const file = Bun.file(destination);
  if (await file.exists()) {
    const hash = new Bun.CryptoHasher("sha256").update(await file.bytes()).digest("hex");
    if (hash === expectedHash) {
      return file;
    }
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    throw new Error(`Native torrent prerequisite download failed (${response.status}): ${url}`);
  }
  const bytes = await response.bytes();
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== expectedHash) {
    throw new Error(`Native torrent prerequisite checksum failed: ${url}`);
  }
  await Bun.write(destination, bytes);
  return Bun.file(destination);
}

if (!(await Bun.file(join(source, ".git/HEAD")).exists())) {
  const clone = Bun.spawn(
    [
      "git",
      "clone",
      "--branch",
      `v${version}`,
      "--depth",
      "1",
      "https://github.com/arvidn/libtorrent.git",
      source,
    ],
    { stderr: "inherit", stdout: "inherit" },
  );
  if ((await clone.exited) !== 0) {
    throw new Error("Unable to fetch the official libtorrent sources");
  }
}
const identity = Bun.spawn(["git", "-C", source, "rev-parse", "HEAD"], {
  stderr: "inherit",
  stdout: "pipe",
});
const actualRevision = (await new Response(identity.stdout).text()).trim();
if ((await identity.exited) !== 0 || actualRevision !== revision) {
  throw new Error("The cached libtorrent checkout does not match the pinned official release");
}
const submodules = Bun.spawn(
  [
    "git",
    "-C",
    source,
    "submodule",
    "update",
    "--init",
    "--recursive",
    "--depth",
    "1",
    "--",
    "deps/libdatachannel",
    "deps/try_signal",
  ],
  { stderr: "inherit", stdout: "inherit" },
);
if ((await submodules.exited) !== 0) {
  throw new Error("Unable to fetch the upstream-pinned WebRTC dependencies");
}
const clean = Bun.spawn(["git", "-C", source, "status", "--porcelain", "--untracked-files=no"], {
  stderr: "inherit",
  stdout: "pipe",
});
const sourceChanges = (await new Response(clean.stdout).text()).trim();
if ((await clean.exited) !== 0 || sourceChanges) {
  throw new Error("The official libtorrent source tree contains local modifications");
}

const [headers, nodeLicense, boostLicense, opensslLicense] = await Promise.all([
  verifiedDownload(
    `https://nodejs.org/dist/v${headersVersion}/node-v${headersVersion}-headers.tar.gz`,
    join(cache, `node-v${headersVersion}-headers.tar.gz`),
    headersHash,
  ),
  verifiedDownload(
    `https://raw.githubusercontent.com/nodejs/node/v${headersVersion}/LICENSE`,
    join(cache, `node-v${headersVersion}-LICENSE`),
    licenseHash,
  ),
  verifiedDownload(
    "https://raw.githubusercontent.com/boostorg/boost/boost-1.92.0/LICENSE_1_0.txt",
    join(cache, "boost-LICENSE_1_0.txt"),
    "c9bff75738922193e67fa726fa225535870d2aa1059f91452c411736284ad566",
  ),
  verifiedDownload(
    "https://raw.githubusercontent.com/openssl/openssl/openssl-3.6.2/LICENSE.txt",
    join(cache, "openssl-LICENSE.txt"),
    "7d5450cb2d142651b8afa315b5f238efc805dad827d91ba367d8516bc9d49e7a",
  ),
]);
const include = join(cache, `node-v${headersVersion}/include/node`);
if (!(await Bun.file(join(include, "node_api.h")).exists())) {
  await new Bun.Archive(Bun.gunzipSync(await headers.bytes())).extract(cache);
}

const inputHash = new Bun.CryptoHasher("sha256");
inputHash.update(
  `${process.platform}/${process.arch}/${revision}/${headersHash}/${signingIdentity}`,
);
inputHash.update(await Bun.file(import.meta.path).bytes());
const inputs = (await readdir(directory)).filter((name) => sourceFiles.test(name)).sort();
const contents = await Promise.all(inputs.map((name) => Bun.file(join(directory, name)).bytes()));
for (const [index, content] of contents.entries()) {
  inputHash.update(inputs[index] ?? "");
  inputHash.update(content);
}
const fingerprint = inputHash.digest("hex");
const previous: { inputSha256?: string; sha256?: string } = (await Bun.file(manifestPath).exists())
  ? await Bun.file(manifestPath).json()
  : {};
const currentHash = (await Bun.file(output).exists())
  ? new Bun.CryptoHasher("sha256").update(await Bun.file(output).bytes()).digest("hex")
  : null;

if (
  previous.inputSha256 !== fingerprint ||
  previous.sha256 !== currentHash ||
  !currentHash ||
  !(await Bun.file(join(buildDirectory, "dependencies.json")).exists())
) {
  const flags = [
    `-DLIBTORRENT_SOURCE_DIR=${source}`,
    `-DNODE_INCLUDE_DIR=${include}`,
    "-DCMAKE_BUILD_TYPE=Release",
    "-DCMAKE_POSITION_INDEPENDENT_CODE=ON",
  ];
  if (process.platform === "darwin") {
    const brew = Bun.which("brew");
    if (brew) {
      const prefix = Bun.spawn([brew, "--prefix"], { stderr: "inherit", stdout: "pipe" });
      const homebrew = (await new Response(prefix.stdout).text()).trim();
      if ((await prefix.exited) !== 0) {
        throw new Error("Unable to locate the native build dependencies");
      }
      flags.push(
        `-DCMAKE_PREFIX_PATH=${join(homebrew, "opt/boost")};${join(homebrew, "opt/openssl@3")}`,
      );
    }
  }
  if (process.platform === "win32") {
    const vcpkg = process.env.VCPKG_ROOT ?? process.env.VCPKG_INSTALLATION_ROOT;
    if (!vcpkg) {
      throw new Error("The Windows native torrent build requires VCPKG_ROOT");
    }
    const nodeLibrary = join(cache, `node-v${headersVersion}-${process.arch}.lib`);
    await verifiedDownload(
      `https://nodejs.org/dist/v${headersVersion}/win-${process.arch}/node.lib`,
      nodeLibrary,
      process.arch === "arm64"
        ? "344c1d69f0b008da7318c29397d552c6ad8d9d6b94c115a35c6eaf278e87d24c"
        : "a3498bf1b8eebb3a07b1c7e9e28703fed4f1ce0b520d5f6898ae607862178cd2",
    );
    flags.push(
      `-DCMAKE_TOOLCHAIN_FILE=${join(vcpkg, "scripts/buildsystems/vcpkg.cmake")}`,
      `-DVCPKG_TARGET_TRIPLET=${process.arch === "arm64" ? "arm64" : "x64"}-windows-static`,
      `-DNODE_LIBRARY=${nodeLibrary}`,
    );
  }
  const generator = process.platform !== "win32" && Bun.which("ninja") ? "Ninja" : null;
  if (generator) {
    flags.push("-G", generator);
  }
  // CMake refuses a build directory configured with another generator, for example after Ninja is
  // installed; dropping its cache reconfigures it while vcpkg packages stay installed.
  const cmakeCache = Bun.file(join(buildDirectory, "CMakeCache.txt"));
  const configured = (await cmakeCache.exists())
    ? (await cmakeCache.text()).match(/^CMAKE_GENERATOR:INTERNAL=(?<generator>.*)$/mu)?.groups
        ?.generator
    : undefined;
  if (configured !== undefined && (generator ? configured !== generator : configured === "Ninja")) {
    await rm(join(buildDirectory, "CMakeCache.txt"), { force: true });
    await rm(join(buildDirectory, "CMakeFiles"), { force: true, recursive: true });
  }
  const configure = Bun.spawn(["cmake", "-S", directory, "-B", buildDirectory, ...flags], {
    stderr: "inherit",
    stdout: "inherit",
  });
  if ((await configure.exited) !== 0) {
    throw new Error(
      "Native torrent configuration failed; install the required C++/Boost.JSON/OpenSSL build dependencies",
    );
  }
  const build = Bun.spawn(
    [
      "cmake",
      "--build",
      buildDirectory,
      "--config",
      "Release",
      "--target",
      "tofu-libtorrent",
      "--parallel",
      String(Math.min(availableParallelism(), 4)),
    ],
    { stderr: "inherit", stdout: "inherit" },
  );
  if ((await build.exited) !== 0) {
    throw new Error("Native torrent module compilation failed");
  }
  const built = join(
    buildDirectory,
    ...(process.platform === "win32" ? ["Release"] : []),
    "tofu-libtorrent.node",
  );
  const candidate = join(runtime, `.tofu-libtorrent-${crypto.randomUUID()}.node`);
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rm(candidate, { force: true }));
  await Bun.write(candidate, await Bun.file(built).bytes());
  if (process.platform === "darwin") {
    const sign = Bun.spawn(
      [
        "codesign",
        "--force",
        "--sign",
        signingIdentity,
        "--options",
        "runtime",
        ...(signingIdentity === "-" ? [] : ["--timestamp"]),
        candidate,
      ],
      { stderr: "inherit", stdout: "inherit" },
    );
    if ((await sign.exited) !== 0) {
      throw new Error("Native torrent module signing failed");
    }
    const verify = Bun.spawn(["codesign", "--verify", "--strict", candidate], {
      stderr: "inherit",
      stdout: "inherit",
    });
    if ((await verify.exited) !== 0) {
      throw new Error("Native torrent module signature verification failed");
    }
  }
  await rename(candidate, output);
}

const licenseFiles = [
  ["libtorrent", join(source, "COPYING")],
  ["try_signal", join(source, "deps/try_signal/LICENSE")],
  ["libdatachannel", join(source, "deps/libdatachannel/LICENSE")],
  ["libjuice", join(source, "deps/libdatachannel/deps/libjuice/LICENSE")],
  ["usrsctp", join(source, "deps/libdatachannel/deps/usrsctp/LICENSE.md")],
  ["plog", join(source, "deps/libdatachannel/deps/plog/LICENSE")],
] as const;
const licenses = await Promise.all(
  licenseFiles.map(async ([name, path]) => `${name}\n${await Bun.file(path).text()}`),
);
await Bun.write(
  join(runtime, "tofu-libtorrent.licenses.txt"),
  `${licenses.join("\n---\n")}\n---\nBoost Software License 1.0\n${await boostLicense.text()}\n---\nOpenSSL\n${await opensslLicense.text()}\n---\nNode-API headers v${headersVersion} (build-time only)\n${await nodeLicense.text()}`,
);
await Bun.write(
  manifestPath,
  JSON.stringify(
    {
      architecture: process.arch,
      dependencies: await Bun.file(join(buildDirectory, "dependencies.json")).json(),
      inputSha256: fingerprint,
      module: "libtorrent/Node-API",
      nodeApi: 8,
      platform: process.platform,
      revision,
      sha256: new Bun.CryptoHasher("sha256").update(await Bun.file(output).bytes()).digest("hex"),
      version,
      webRtc: true,
    },
    null,
    2,
  ),
);
