import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { chmod, mkdir, mkdtemp, stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { downloadFrom, peer } from "../../tests/helpers/peer";
import { waitFor } from "../../tests/helpers/poll";

const image = process.env.TOFU_IMAGE ?? "tofu";
const name = "tofu-test";
const origin = "http://127.0.0.1:3031";
const [uid, gid] = [1234, 1235];
const blanks = /\s+/u;
const CODE = /[0-9A-Z]{5}-[0-9A-Z]{5}/u;
const chrome = Bun.which("google-chrome");

async function docker(args: string[], input = "") {
  const child = Bun.spawn(["docker", ...args], {
    stderr: "pipe",
    stdin: new Blob([input]),
    stdout: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stderr, stdout: stdout.trim() };
}

async function run(args: string[], input?: string) {
  const { code, stderr, stdout } = await docker(args, input);
  strictEqual(code, 0, `docker ${args[0]} failed: ${stderr}`);
  return stdout;
}

async function printedCode() {
  const { stdout } = await docker(["logs", name]);
  const code = stdout.match(CODE)?.[0];
  ok(code, `No code in:\n${stdout}`);
  return code;
}

async function pairOwner() {
  const code = await printedCode();
  const answer = await treaty<Api>(origin).api.auth.pair.post(
    { code, kind: "browser", label: "Image test", nonce: crypto.randomUUID().replaceAll("-", "") },
    { headers: { origin } },
  );
  data(answer);
  const cookie = answer.response.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { client: treaty<Api>(origin, { headers: { cookie, origin } }).api, code };
}

type Client = ReturnType<typeof treaty<Api>>["api"];

function data<Value>(result: { data: Value | null; error: unknown }) {
  strictEqual(result.error, null, JSON.stringify(result.error));
  ok(result.data !== null);
  return result.data;
}

async function start(folders: { config: string; data: string }, options: string[] = []) {
  await run([
    "run",
    "--detach",
    ...["--name", name, "--env", "TZ=Europe/Paris", "--env", "UMASK=002"],
    ...["--volume", `${folders.config}:/config`, "--volume", `${folders.data}:/data`],
    ...["--publish", "3031:3031", "--publish", "6881:6881", "--publish", "6881:6881/udp"],
    ...options,
    image,
  ]);
  const health = await waitFor(
    () => run(["inspect", "--format", "{{.State.Status}} {{.State.Health.Status}}", name]),
    (current) => current !== "running starting",
    120_000,
  );
  strictEqual(health, "running healthy");
}

async function stop() {
  const started = performance.now();
  await run(["stop", "--time", "60", name]);
  const seconds = (performance.now() - started) / 1000;
  strictEqual(await run(["inspect", "--format", "{{.State.ExitCode}}", name]), "0");
  ok(seconds < 30, `The container took ${seconds} s to stop`);
  await run(["rm", name]);
  console.log(`Stopped in ${seconds.toFixed(1)} s`);
}

async function seeding(api: Client, id: string) {
  const torrent = await waitFor(
    async () => data(await api.torrents({ id }).get()),
    ({ status }) => status === "seeding",
    60_000,
  );
  strictEqual(torrent.error, null);
  strictEqual(torrent.progress, 1);
}

async function browse(code: string) {
  const host = Object.values(networkInterfaces())
    .flat()
    .find((item) => item?.family === "IPv4" && !item.internal)?.address;
  const site = `http://${host}:3031`;
  await using page = new Bun.WebView({
    backend: { path: chrome ?? undefined, type: "chrome" },
    height: 1000,
    width: 1440,
  });
  const shows = (text: string) =>
    waitFor(
      () => page.evaluate<string>("document.body.innerText"),
      (content) => content.includes(text),
      30_000,
    );
  const capture = async (file: string) => {
    for (const width of [1440, 390]) {
      // biome-ignore lint/performance/noAwaitInLoops: One page shows one size at a time.
      await page.resize(width, 1200);
      await Bun.sleep(1000);
      await Bun.write(
        join(process.env.TOFU_SCREENSHOTS ?? "/tmp/tofu-screenshots", `${file}-${width}.png`),
        await page.screenshot(),
      );
    }
    await page.resize(1440, 1000);
  };
  await page.navigate(site);
  await shows("Enter the code printed in this container's log");
  strictEqual(await page.evaluate("location.pathname"), "/pair");
  strictEqual(await page.evaluate("window.isSecureContext"), false);
  await page.click("#pair-code");
  await page.type(code);
  await capture("pair");
  await page.click("button[type=submit]");
  await waitFor(
    () => page.evaluate("location.pathname"),
    (path) => path === "/",
    30_000,
  );
  await page.navigate(`${site}/settings/connections`);
  await shows("Help improve Tofu?");
  await page.evaluate(
    "[...document.querySelectorAll('button')].find((button) => button.textContent === 'No thanks').click()",
  );
  await shows("Image test");
  await shows("2 authorized devices");
  await page.click('button[aria-label="Copy This server address"]');
  await shows("Copied.");
  await capture("devices");
}

async function check() {
  const directory = await mkdtemp(join(process.env.RUNNER_TEMP ?? "/tmp", "tofu-image-"));
  const folders = { config: join(directory, "config"), data: join(directory, "data") };
  const accounts = ["--env", `PUID=${uid}`, "--env", `PGID=${gid}`];
  const bytes = Number(await run(["image", "inspect", "--format", "{{.Size}}", image]));
  console.log(`Image: ${(bytes / 1024 ** 2).toFixed(0)} MiB, ${process.arch}`);

  await start(folders, accounts);
  const server = await run(["exec", name, "cat", "/proc/1/task/1/children"]);
  const status = await run([
    ...["exec", name, "cat"],
    ...["status", "limits"].map((file) => `/proc/${server}/${file}`),
  ]);
  const lines = new Set(status.split("\n").map((line) => line.trim().split(blanks).join(" ")));
  for (const line of [
    `Uid: ${uid} ${uid} ${uid} ${uid}`,
    `Gid: ${gid} ${gid} ${gid} ${gid}`,
    "NoNewPrivs: 1",
    "CapEff: 0000000000000000",
  ]) {
    ok(lines.has(line), `${line} is missing in:\n${status}`);
  }
  ok(
    [...lines].some((line) => line.startsWith("Max open files 65536 ")),
    status,
  );
  strictEqual(
    await run(["exec", name, "bun", "-e", "console.log(new Date(0).getTimezoneOffset())"]),
    "-60",
  );

  const { client: api, code: used } = await pairOwner();
  const search = await docker([
    ...["exec", name, "grep", "-rlF"],
    ...["-e", used, "-e", used.replace("-", ""), "/config"],
  ]);
  strictEqual(search.code, 1, `The code is in ${search.stdout}`);
  const settings = data(await api.settings.get());
  strictEqual(settings.downloadPath, "/data/torrents");
  deepStrictEqual(
    [settings.network?.listenPort, settings.network?.lsd, settings.network?.natPmp],
    [6881, false, false],
  );
  strictEqual(settings.network?.natUpnp, false);
  strictEqual((await fetch(`${origin}/api/state`)).status, 401);
  strictEqual(await (await fetch(`${origin}/health`)).text(), "ok");
  const address = await run([
    ...["inspect", "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", name],
  ]);
  const neighbor = await run([
    ...["run", "--rm", "--entrypoint", "bun", image, "-e"],
    `for (const path of ["/api/state", "/transmission/rpc"]) console.log((await fetch("http://${address}:3031" + path)).status)`,
  ]);
  strictEqual(neighbor, "401\n401");

  const gateway = await run([
    ...["network", "inspect", "bridge", "--format"],
    "{{range .IPAM.Config}}{{.Gateway}}{{end}}",
  ]);
  await using source = await peer(4_000_000, "Film.mkv", { bindAddress: gateway });
  data(await api.torrents.post({ paused: false, source: source.magnet }));
  await seeding(api, source.id);
  const path = join(folders.data, "torrents", source.filename);
  deepStrictEqual(await Bun.file(path).bytes(), new Uint8Array(source.bytes));
  const saved = await stat(path);
  // biome-ignore lint/suspicious/noBitwiseOperators: The permissions are the low bits of the mode.
  deepStrictEqual([saved.uid, saved.gid, saved.mode & 0o777], [uid, gid, 0o664]);
  deepStrictEqual(
    new Uint8Array(await downloadFrom("127.0.0.1:6881", source.torrentFile)),
    new Uint8Array(source.bytes),
  );
  strictEqual((await docker(["logs", name])).stderr.includes("not on a volume"), false);
  await run(["exec", name, "sh", "-c", "sleep 1 &"]);
  await Bun.sleep(2000);
  const states = await run(["exec", name, "sh", "-c", "grep -h ^State: /proc/[0-9]*/status"]);
  strictEqual(states.includes("zombie"), false, states);
  await stop();

  const mounted = [join(directory, "films"), join(directory, "music")];
  for (const folder of mounted) {
    // biome-ignore lint/performance/noAwaitInLoops: Two folders are prepared in order.
    await mkdir(folder);
    await Bun.write(join(folder, "file"), "kept");
  }
  const [films, music] = mounted;
  const owner = (await stat(directory)).uid;
  await start(folders, [
    ...accounts,
    ...[
      "--env",
      "TOFU_PAIR=1",
      "--volume",
      `${films}:/config/my films [4K]:ro`,
      "--volume",
      `${music}:/config/music`,
    ],
  ]);
  for (const kept of mounted.flatMap((folder) => [folder, join(folder, "file")])) {
    // biome-ignore lint/performance/noAwaitInLoops: Each owner is compared on its own.
    strictEqual((await stat(kept)).uid, owner, kept);
  }
  await seeding(api, source.id);
  if (chrome) {
    await browse(await printedCode());
    strictEqual(data(await api.access.devices.get()).filter((device) => device.owner).length, 2);
  }
  await stop();

  for (const options of [[], ["--user", `${uid}:${gid}`]]) {
    // biome-ignore lint/performance/noAwaitInLoops: One container runs at a time.
    const { code, stderr } = await docker(["run", "--rm", ...options, image, "true"]);
    strictEqual(code, 0, stderr);
    strictEqual(
      stderr.trim(),
      "Warning: /data/torrents is not on a volume. Files saved there are lost when this container is recreated.",
    );
  }

  const invalid = await docker(["run", "--rm", "--env", "PUID=media", image]);
  strictEqual(invalid.code, 1);
  ok(invalid.stderr.includes("PUID and PGID must be numbers"), invalid.stderr);
  const large = await docker(["run", "--rm", "--env", "PUID=4294967296", image]);
  strictEqual(large.code, 1);
  ok(large.stderr.includes("PUID and PGID must have 9 digits or fewer"), large.stderr);

  const separate = { config: join(directory, "own-config"), data: join(directory, "own-data") };
  for (const folder of Object.values(separate)) {
    // biome-ignore lint/performance/noAwaitInLoops: Two folders are prepared in order.
    await mkdir(folder);
    await chmod(folder, 0o777);
  }
  await start(separate, ["--user", `${uid}:${gid}`]);
  const { client: own } = await pairOwner();
  strictEqual(data(await own.settings.get()).downloadPath, "/data/torrents");
  await stop();
}

const [checked] = await Promise.allSettled([check()]);
if (checked.status === "rejected") {
  console.error(checked.reason);
  const logs = await docker(["logs", name]);
  console.error(logs.stdout, logs.stderr);
  await docker(["rm", "--force", name]);
  process.exit(1);
}
console.log("The image works");
process.exit(0);
