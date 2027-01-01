import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function run(...command: string[]) {
  const result = Bun.spawnSync(command, { stderr: "pipe", stdout: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString();
}

const attachedDisk = /^\/dev\/disk\d+/mu;
const detachAttempts = 40;

async function detach(disk: string) {
  const command = ["hdiutil", "detach", disk, "-force"];
  for (let attempt = 1; ; attempt += 1) {
    const { exitCode, stderr } = Bun.spawnSync(command, { stderr: "pipe", stdout: "pipe" });
    if (exitCode === 0) {
      return;
    }
    const reason = stderr.toString();
    if (attempt === detachAttempts || !reason.includes("Resource busy")) {
      const holders = Bun.spawnSync(["lsof", disk, `${disk}s1`]).stdout.toString();
      throw new Error(
        `${command.join(" ")} failed after ${attempt} attempts: ${reason}Held by: ${holders || "no listed process"}`,
      );
    }
    // biome-ignore lint/performance/noAwaitInLoops: macOS can keep an unmounted disk busy for seconds.
    await Bun.sleep(250);
  }
}

export const hardLinklessVolumeSupported =
  process.platform === "darwin" ||
  (process.platform === "linux" && Bun.which("mkfs.vfat") !== null);

export const smallVolumeSupported =
  process.platform === "darwin" ||
  (process.platform === "linux" &&
    Bun.which("sudo") !== null &&
    Bun.which("mkfs.ext4") !== null &&
    Bun.spawnSync(["sudo", "-n", "true"]).exitCode === 0);

async function windowsVolume(fileSystem: "exFAT" | "FAT") {
  const directory = realpathSync.native(await mkdtemp(join(tmpdir(), "tofu-drive-")));
  const image = join(directory, "drive.vhdx");
  const select = `select vdisk file="${image}"`;
  let output = "";
  let root = "";
  function script(...lines: string[]) {
    const commands = join(directory, "diskpart.txt");
    writeFileSync(commands, lines.join("\r\n"));
    const { exitCode, stdout } = Bun.spawnSync(["diskpart", "/s", commands], { stdout: "pipe" });
    output = stdout.toString();
    return exitCode === 0;
  }
  await using setup = new AsyncDisposableStack();
  setup.defer(async () => await rm(directory, { force: true, recursive: true }));
  setup.defer(async () => {
    if (root && existsSync(`${root}:\\`)) {
      await disconnect();
    } else {
      script(select, "detach vdisk");
    }
  });
  async function appears(letter: string) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (existsSync(`${letter}:\\`)) {
        return true;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Windows shows a new drive a moment later.
      await Bun.sleep(250);
    }
    return false;
  }
  function attach(letter: string) {
    script(select, "attach vdisk", "select partition 1", `assign letter=${letter}`);
  }
  const made = script(
    `create vdisk file="${image}" maximum=300 type=expandable`,
    select,
    "attach vdisk",
    "convert mbr",
    "create partition primary",
    `format fs=${fileSystem === "FAT" ? "fat32" : "exfat"} quick`,
    "detach vdisk",
  );
  if (!made) {
    throw new Error(`No drive was made: ${output}`);
  }
  for (const letter of "RSTUVWXYZ") {
    if (!existsSync(`${letter}:\\`)) {
      attach(letter);
      // biome-ignore lint/performance/noAwaitInLoops: One letter is tried after the other.
      if (await appears(letter)) {
        root = letter;
        break;
      }
      script(select, "detach vdisk");
    }
  }
  if (!root) {
    throw new Error(`The drive got no letter: ${output}`);
  }
  const path = `${root}:\\`;
  function connect() {
    for (let attempt = 0; !existsSync(path); attempt += 1) {
      if (attempt === 40) {
        throw new Error(`The drive did not return: ${output}`);
      }
      if (attempt % 10 === 0) {
        attach(root);
      }
      Bun.sleepSync(250);
    }
  }
  async function disconnect() {
    for (let attempt = 0; existsSync(path); attempt += 1) {
      if (attempt === 40) {
        throw new Error(`The drive did not leave: ${output}`);
      }
      if (attempt % 10 === 0) {
        script(select, "detach vdisk");
      }
      // biome-ignore lint/performance/noAwaitInLoops: Windows removes the letter a moment later.
      await Bun.sleep(250);
    }
  }
  const cleanup = setup.move();
  return {
    connect,
    disconnect,
    path,
    [Symbol.asyncDispose]: async () => await cleanup.disposeAsync(),
  };
}

const windowsDrives =
  process.platform === "win32" &&
  (process.env.CI !== undefined || Bun.spawnSync(["net", "session"]).exitCode === 0);

export const fatFileSystems: ("exFAT" | "FAT")[] =
  windowsDrives || (smallVolumeSupported && hardLinklessVolumeSupported)
    ? [
        "FAT",
        ...(process.platform !== "linux" || Bun.which("mkfs.exfat") ? (["exFAT"] as const) : []),
      ]
    : [];

export async function smallVolume(
  {
    fileSystem = process.platform === "darwin" ? "exFAT" : "FAT",
    hardLinks,
  }: { fileSystem?: "exFAT" | "FAT"; hardLinks: boolean } = { hardLinks: true },
) {
  if (process.platform === "win32") {
    return await windowsVolume(fileSystem);
  }
  const unlinked = fileSystem === "FAT" ? "MS-DOS" : "ExFAT";
  const directory = await mkdtemp(join(tmpdir(), "tofu-drive-"));
  const image = join(directory, "drive.dmg");
  const path = join(directory, "drive");
  let connected = false;
  let disk = "";
  await mkdir(path);
  const macOS = process.platform === "darwin";
  if (macOS) {
    run(
      "hdiutil",
      "create",
      "-size",
      "16m",
      "-fs",
      hardLinks ? "HFS+" : unlinked,
      "-volname",
      "TofuDrive",
      image,
    );
  } else {
    run("truncate", "-s", "16M", image);
    if (hardLinks) {
      run("mkfs.ext4", "-q", "-m", "0", "-O", "^has_journal", image);
    } else {
      run(fileSystem === "FAT" ? "mkfs.vfat" : "mkfs.exfat", image);
    }
  }
  function connect() {
    if (macOS) {
      const attached = run("hdiutil", "attach", "-nobrowse", "-mountpoint", path, image);
      disk = attached.match(attachedDisk)?.[0] ?? path;
    } else {
      const owner = String(process.getuid?.() ?? 0);
      if (hardLinks) {
        run("sudo", "-n", "mount", "-o", "loop", image, path);
        run("sudo", "-n", "chown", owner, path);
      } else {
        run("sudo", "-n", "mount", "-o", `loop,uid=${owner}`, image, path);
      }
    }
    connected = true;
  }
  async function disconnect() {
    if (macOS) {
      await detach(disk);
    } else {
      run("sudo", "-n", "umount", path);
    }
    connected = false;
  }
  connect();
  return {
    connect,
    disconnect,
    path,
    async [Symbol.asyncDispose]() {
      if (connected) {
        await disconnect();
      }
      await rm(directory, { force: true, recursive: true });
    },
  };
}
