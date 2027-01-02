import { Database } from "bun:sqlite";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import parseTorrent from "parse-torrent";
import { versionedPeer } from "./tests/helpers/hybrid-peer.ts";
import { fixtureEngine, peer } from "./tests/helpers/peer.ts";

const packages = { "0.6.5": resolve(process.env.OLD_PACKAGE), "0.7.0": resolve(process.env.NEW_PACKAGE) };
const root = mkdtempSync(join(tmpdir(), "tofu-upgrade-"));
const failures = [];
const mac = process.platform === "darwin";
const windows = process.platform === "win32";

function check(name, ok, detail) {
  console.log(`PROBE ${ok ? "OK  " : "FAIL"} ${name}${detail === undefined ? "" : `: ${detail}`}`);
  if (!ok) failures.push(name);
}
const note = (text) => console.log(`PROBE      ${text}`);
const step = (text) => console.log(`== ${text}`);
async function until(read, ready, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out: ${JSON.stringify(last)?.slice(0, 1500)}`);
}

const usage = mac
  ? dlopen("libproc.dylib", { proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 } })
  : null;
/** Bytes one process read: from the disk on Linux and macOS, from anywhere on Windows. */
function readBytes(pid) {
  if (mac) {
    const info = new Uint8Array(512);
    if (usage.symbols.proc_pid_rusage(pid, 2, ptr(info)) !== 0) throw new Error("proc_pid_rusage failed");
    return Number(new DataView(info.buffer).getBigUint64(144, true));
  }
  if (windows) {
    const { stdout } = Bun.spawnSync([
      "powershell", "-NoProfile", "-Command",
      `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").ReadTransferCount`,
    ]);
    return Number(stdout.toString().trim());
  }
  return Number(/^read_bytes: (\d+)/mu.exec(readFileSync(`/proc/${pid}/io`, "utf8"))[1]);
}
function dropCaches() {
  if (mac) Bun.spawnSync(["sudo", "purge"]);
  else if (!windows) Bun.spawnSync(["sudo", "sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches"]);
}

function layout(version) {
  const folder = packages[version];
  const resources = join(folder, mac ? "Contents/Resources" : "Resources");
  return {
    bun: join(folder, mac ? "Contents/MacOS/bun" : windows ? "bin/bun.exe" : "bin/bun"),
    entry: join(resources, "app/furin/app.js"),
  };
}
let nextPort = 23_100;
async function start(version, home) {
  const own = (nextPort += 1);
  const { bun, entry } = layout(version);
  mkdirSync(home, { recursive: true });
  const child = Bun.spawn([bun, join(import.meta.dir, "serve.mjs"), entry, String(own)], {
    cwd: dirname(bun),
    env: {
      ...process.env,
      APPDATA: join(home, "data"),
      FURIN_APP_DATA_DIR: undefined,
      HOME: home,
      NODE_ENV: "production",
      TOFU_DISCOVERY: "0",
      TOFU_TAILSCALE_CLI: join(home, "not-installed"),
      USERPROFILE: home,
      XDG_DATA_HOME: join(home, "data"),
    },
    stderr: Bun.file(join(root, `${own}.err`)),
    stdin: "pipe",
    stdout: Bun.file(join(root, `${own}.out`)),
  });
  const url = `http://127.0.0.1:${own}`;
  const output = async () =>
    `${await Bun.file(join(root, `${own}.err`)).text()}\n${await Bun.file(join(root, `${own}.out`)).text()}`.slice(-3000);
  try {
    await until(async () => {
      if (child.exitCode !== null) throw new Error("exited");
      return await fetch(`${url}/.well-known/tofu`, { signal: AbortSignal.timeout(1000) }).then(({ ok }) => ok, () => false);
    }, Boolean, 60);
  } catch (error) {
    throw new Error(`${version} did not start (${error.message}):\n${await output()}`);
  }
  async function call(method, path, body, ms = 60_000) {
    const form = body instanceof FormData;
    const response = await fetch(`${url}/api${path}`, {
      body: form ? body : body && JSON.stringify(body),
      headers: body && !form ? { "content-type": "application/json" } : {},
      method,
      signal: AbortSignal.timeout(ms),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : null;
  }
  return {
    call,
    child,
    url,
    get: (id) => call("GET", `/torrents/${id}`),
    async kill() {
      child.kill("SIGKILL");
      await child.exited;
    },
    async stop() {
      const started = Date.now();
      child.stdin.write("stop\n");
      child.stdin.end();
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      const code = await child.exited;
      clearTimeout(timer);
      check(`${version} stops cleanly`, code === 0, `exit code ${code} after ${Date.now() - started} ms`);
    },
  };
}

const shots = resolve("shots");
mkdirSync(shots, { recursive: true });
/** A picture for the report; a missing browser never changes the result. */
async function shot(app, name, path = "/") {
  try {
    await using view = new Bun.WebView({ backend: "chrome", height: 900, width: 1440 });
    await view.navigate(`${app.url}${path}`);
    await Bun.sleep(4000);
    await Bun.write(join(shots, `${process.platform}-${name}.png`), await view.screenshot());
    note(`picture ${name}`);
  } catch (error) {
    note(`no picture ${name}: ${error.message}`);
  }
}

/** Ticks and types in the forms with real clicks and keys, and reads what the screen shows. */
async function forms(app, version, torrent) {
  const expected = true;
  const say = (name, ok, detail) => (expected ? check(`forms ${version}: ${name}`, ok, detail) : note(`forms ${version}: ${name}: ${ok ? "shown" : "NOT shown"} ${detail ?? ""}`));
  let view;
  try {
    view = new Bun.WebView({ backend: "chrome", height: 900, width: 1440 });
    await view.navigate("about:blank");
  } catch (error) {
    note(`forms ${version}: no browser here: ${error.message}`);
    return;
  }
  const q = JSON.stringify;
  const wait = (expression, seconds = 15) => until(() => view.evaluate(expression), Boolean, seconds);
  const press = async (selector) => {
    await wait(`Boolean(document.querySelector(${q(selector)}))`);
    await Bun.sleep(500);
    await view.evaluate(`document.querySelector(${q(selector)}).click()`);
  };
  const click = async (selector) => {
    await wait(`Boolean(document.querySelector(${q(selector)}))`);
    await Bun.sleep(600);
    const at = await view.evaluate(`(() => { const e = document.querySelector(${q(selector)}); e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await view.click(at.x, at.y);
    await Bun.sleep(600);
  };
  const ticked = async (selector, label) => {
    const box = `[data-slot="field"]:has(> ${selector}) > [data-slot="checkbox"]`;
    const read = () => view.evaluate(`document.querySelector(${q(box)}).getAttribute("aria-checked") + " " + Boolean(document.querySelector(${q(`${box} [data-slot="checkbox-indicator"]`)}))`);
    await wait(`Boolean(document.querySelector(${q(box)}))`);
    const before = await read();
    say(`${label}, before the click`, before === "false false", before);
    await click(box);
    const now = await read();
    say(label, now === "true true", now);
  };
  const typed = async (selector, text, label) => {
    await click(selector);
    await view.evaluate(`document.querySelector(${q(selector)}).select()`);
    for (const letter of text) {
      await view.type(letter);
      await Bun.sleep(40);
    }
    await Bun.sleep(400);
    const now = await view.evaluate(`document.querySelector(${q(selector)}).value`);
    say(label, now === text, q(now));
  };
  const picture = async (name) => Bun.write(join(shots, `${process.platform}-forms-${version}-${name}.png`), await view.screenshot());
  const part = async (name, work) => {
    try {
      await work();
    } catch (error) {
      say(name, false, error.message.slice(0, 400));
    }
    await picture(name).catch(() => {});
  };
  await part("delete", async () => {
    await view.navigate(app.url);
    await press(`[aria-label=${q(`Remove ${torrent}`)}]`);
    await ticked("#remove-files", "the box Also delete downloaded files");
    say("the warning about the deletion", await view.evaluate(`document.body.innerText.includes("Deleting these files is permanent.")`));
  });
  await part("new-tab", async () => {
    await view.navigate(app.url);
    await press('[aria-label="Create a tab"]');
    await typed("#destination-name", "My films", "the name of a new tab");
    await ticked("#thread-auto-add", "the box Add .torrent files from this folder");
  });
  try {
    await app.call("PUT", "/plugins/transmission", { enabled: true });
    await view.navigate(`${app.url}/settings/plugins`);
    await wait(`Boolean([...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Add server"))`);
    await Bun.sleep(500);
    await view.evaluate(`[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Add server").click()`);
    for (const [id, text] of [["origin", "http://192.0.2.10:9091"], ["username", "somebody"], ["password", "nothing"]]) {
      await click(`#transmission-${id}`);
      await view.evaluate(`document.querySelector("#transmission-${id}").select()`);
      for (const letter of text) await view.type(letter);
      await Bun.sleep(400);
      const now = await view.evaluate(`document.querySelector("#transmission-${id}").value`);
      note(`forms ${version}: Transmission ${id}: ${now === text ? "shown" : "NOT shown"} ${q(now)}`);
    }
    await picture("transmission");
  } catch (error) {
    note(`forms ${version}: Transmission not tried: ${error.message.slice(0, 300)}`);
  }
  await app.call("PUT", "/plugins/transmission", { enabled: false }).catch(() => {});
  view.close();
}

const describe = (torrents) =>
  JSON.stringify(
    torrents
      .map(({ destinationId, error, id, name, progress, status, storageIssue }) => ({ destinationId, error, id, name, progress: status === "seeding" ? "done" : progress, status, storageIssue }))
      .toSorted((one, other) => one.id.localeCompare(other.id)),
  );
const state = async (app) => (await app.call("GET", "/state")).torrents;

function databaseOf(home) {
  const [path] = [...new Bun.Glob("**/*.sqlite").scanSync({ cwd: home, dot: true })];
  return join(home, path);
}
/** Compares every recorded folder and file with the exact number on the disk. */
function numbers(home) {
  using db = new Database(databaseOf(home), { readonly: true });
  const result = { files: 0, large: 0, wrong: [] };
  const compare = (path, record) => {
    const { ino } = lstatSync(path, { bigint: true });
    const large = ino > BigInt(Number.MAX_SAFE_INTEGER);
    result.files += 1;
    result.large += large ? 1 : 0;
    if (large ? record.exactIno !== String(ino) : record.ino !== Number(ino)) {
      result.wrong.push(`${path}: ${JSON.stringify(record)} on disk ${ino}`);
    }
  };
  for (const { value } of db.query("SELECT value FROM torrents").all()) {
    const entry = JSON.parse(value);
    const folder = entry.detail?.savePath ?? entry.savePath;
    for (const file of entry.storageFiles ?? []) compare(join(folder, file.path), file);
    if (entry.storageRoot && folder && existsSync(folder)) compare(folder, entry.storageRoot);
  }
  return result;
}
const dates = (folder) =>
  JSON.stringify(
    readdirSync(folder, { recursive: true })
      .map((name) => [String(name), statSync(join(folder, name))])
      .filter(([, stats]) => stats.isFile())
      .map(([name, stats]) => [name, stats.size, stats.mtimeMs])
      .toSorted(([one], [other]) => one.localeCompare(other)),
  );

async function bigPeer(length, filename) {
  const directory = mkdtempSync(join(tmpdir(), "tofu-big-"));
  const path = join(directory, filename);
  writeFileSync(path, randomBytes(length));
  const { engine, lease } = await fixtureEngine();
  const created = await engine.create_torrent({ created_by: "Upgrade proof", path, piece_length_bytes: 4 * 1024 * 1024 });
  if (created.error) throw created.error;
  const seed = await engine.start_seed({ listen_address: "127.0.0.1:0", source_path: path, torrent: created.data });
  if (seed.error) throw seed.error;
  const { data } = await until(() => engine.snapshot(seed.data), (result) => result.data?.listening && result.data.phase === "seeding", 180);
  const { infoHash } = await parseTorrent(created.data);
  return {
    filename,
    id: infoHash,
    magnet: `magnet:?xt=urn:btih:${infoHash}&x.pe=127.0.0.1:${data.bound_address.split(":").pop()}`,
    path,
    async [Symbol.asyncDispose]() {
      await engine.remove(seed.data);
      await lease.disposeAsync();
    },
  };
}
/** Raises the file numbers that Windows gives, as on a drive in use for some time. */
function age(folder) {
  mkdirSync(folder, { recursive: true });
  for (let round = 0; round < 40; round += 1) {
    for (let file = 0; file < 60; file += 1) writeFileSync(join(folder, `x${file}`), "");
    for (let file = 0; file < 60; file += 1) rmSync(join(folder, `x${file}`));
  }
}

/** A client that dials Tofu and announces its own listen port, as libtorrent and Transmission do. */
function namedPeer(port, hash) {
  const events = [];
  let open = true;
  let received = 0;
  let socket;
  const enter = (attempt) => {
    if (!open || attempt > 8) return;
    socket = connect({ host: "127.0.0.1", localAddress: "127.0.0.10", port });
    socket.once("connect", () => {
      const hello = Buffer.alloc(68);
      hello[0] = 19;
      hello.write("BitTorrent protocol", 1);
      hello[25] = 0x10;
      hello.set(Buffer.from(hash.slice(0, 40), "hex"), 28);
      hello.set(randomBytes(20), 48);
      const fields = Buffer.from("d1:mde1:pi6882ee");
      const extended = Buffer.alloc(6 + fields.length);
      extended.writeUInt32BE(fields.length + 2);
      extended[4] = 20;
      extended.set(fields, 6);
      socket.write(Buffer.concat([hello, extended]));
      events.push(`sent ${attempt}`);
    });
    socket.on("data", (bytes) => (received += bytes.length));
    socket.on("error", (error) => events.push(error.code));
    socket.on("close", () => {
      events.push("closed");
      if (received === 0) setTimeout(enter, 1000, attempt + 1);
    });
  };
  enter(1);
  return {
    describe: () => `${events.join()} ${received} bytes received`,
    joined: () => received > 0,
    [Symbol.dispose]: () => {
      open = false;
      socket.destroy();
    },
  };
}
async function joined(version, kind) {
  await using hybrid = await versionedPeer("hybrid", { "a.bin": 40_000, "b.bin": 12 * 1024 * 1024 });
  const app = await start(version, join(root, `named-${version}-${kind}`));
  await app.call("PATCH", "/settings", { downloadLimit: 1024 * 1024 });
  await app.call("POST", "/torrents", { paused: false, source: hybrid.magnet });
  await until(() => app.get(hybrid.id), ({ downloaded }) => downloaded > 1024 * 1024);
  const { port } = (await app.call("GET", "/host")).session;
  using named = namedPeer(port, kind === "v1" ? hybrid.id : hybrid.idV2);
  await Bun.sleep(3000);
  const before = await app.get(hybrid.id).catch(({ message }) => ({ downloaded: message }));
  const outcome = await until(() => app.get(hybrid.id), ({ progress }) => progress === 1, 30).then(
    () => "completes",
    () => "stops",
  );
  const after = await app.get(hybrid.id).catch(({ message }) => ({ status: message }));
  const label = `${version}, hybrid download, peer with a named port (${kind} hash)`;
  note(`${label}: ${outcome}, ${before.downloaded} then ${after.downloaded} bytes, ${after.status}, ${after.error}; peer ${named.describe()}`);
  if (kind === "v1") await shot(app, `hybrid-${version}`);
  const asked = Date.now();
  const pause = await app.call("POST", `/torrents/${hybrid.id}/pause`, {}, 15_000).then(() => "answers", ({ name }) => name);
  note(`${label}: Pause ${pause} after ${Date.now() - asked} ms`);
  check(`${label}: the peer really joined`, named.joined());
  if (version === "0.7.0") {
    check(`${label}: completes`, outcome === "completes");
    check(`${label}: Pause answers`, pause === "answers");
    const folder = [...new Bun.Glob("**/Shared/b.bin").scanSync({ cwd: join(root, `named-${version}-${kind}`), dot: true })][0];
    check(
      `${label}: the files are right`,
      folder !== undefined &&
        Buffer.from(hybrid.files[1].bytes).equals(readFileSync(join(root, `named-${version}-${kind}`, folder))),
    );
    await app.stop();
  } else {
    await app.kill();
  }
  return outcome;
}

const size = Number(process.env.SIZE_MIB ?? 1024) * 1024 * 1024;
const home = join(root, "library");
const downloads = join(home, "chosen");
step(`1. 0.6.5 writes the library (${process.platform} ${process.arch})`);
age(downloads);
let app = await start("0.6.5", home);
const peers = new AsyncDisposableStack();
const big = peers.use(await bigPeer(size, "Big film.mkv"));
const small = peers.use(await peer(300_000, "Small.mkv"));
const multi = peers.use(await versionedPeer("v1", { "a.bin": 100_000, "b.bin": 200_000, "c.bin": 50_000 }));
const hybrid = peers.use(await versionedPeer("hybrid", { "a.bin": 40_000, "b.bin": 200_000 }));
const partial = peers.use(await peer(8 * 1024 * 1024, "Partial.mkv"));
const places = {};
for (const name of ["films", "anime", "mixed"]) {
  // 0.6.3 took two neighboring folders for one when Windows numbers are above 2^53: keep them apart.
  for (let gap = 0; gap < 8; gap += 1) mkdirSync(join(home, "gaps", `${name}${gap}`), { recursive: true });
  mkdirSync(join(downloads, name), { recursive: true });
  note(`folder ${name}: number ${lstatSync(join(downloads, name), { bigint: true }).ino}`);
  places[name] = await app.call("POST", "/destinations", { downloadPath: join(downloads, name), name });
}
const add = (source, place) => app.call("POST", "/torrents", { destinationId: places[place].id, paused: false, source });
const seeding = (id, seconds) => until(() => app.get(id), ({ status }) => status === "seeding", seconds);
await add(big.magnet, "films");
await add(small.magnet, "anime");
const form = new FormData();
form.set("destinationId", places.anime.id);
form.set("file", multi.file);
form.set("paused", "true");
await app.call("POST", "/torrents/file", form);
await app.call("PUT", `/torrents/${multi.id}/files/1`, { priority: "skip" });
await app.call("POST", `/torrents/${multi.id}/resume`, {});
await app.call("POST", `/torrents/${multi.id}/peers`, { peer: multi.address });
await add(hybrid.magnet, "mixed");
await seeding(big.id, 300);
for (const { id } of [small, multi, hybrid]) await seeding(id);
await app.call("PATCH", "/settings", { downloadLimit: 512 * 1024 });
await add(partial.magnet, "films");
await until(() => app.get(partial.id), ({ downloaded, progress }) => downloaded > 1024 * 1024 && progress < 1);
await app.call("POST", `/torrents/${partial.id}/pause`, {});
await Bun.sleep(12_000);
await shot(app, "library-0.6.5");
const written = describe(await state(app));
const settings = await app.call("GET", "/settings");
const destinations = JSON.stringify(await app.call("GET", "/state").then((value) => value.destinations));
await app.stop();
note(written);
const disk = dates(downloads);
const old = numbers(home);
note(`0.6.5 recorded ${old.files} folders and files, ${old.large} with a number above 2^53, ${old.wrong.length} without the exact number`);
await using _peers = peers;

async function open(version, name) {
  dropCaches();
  const began = performance.now();
  app = await start(version, home);
  const seen = new Set();
  await until(async () => await state(app), (torrents) => {
    for (const { name: torrent, status } of torrents) if (/check|verif|download/u.test(status)) seen.add(`${torrent} ${status}`);
    return describe(torrents) === written;
  }, 90).catch(async () => note(`${name}: differs: ${describe(await state(app))}`));
  const ready = Math.round(performance.now() - began);
  await Bun.sleep(15_000);
  const read = readBytes(app.child.pid) / 1024 ** 2;
  note(`${name}: same library after ${ready} ms, ${read.toFixed(0)} MiB read, states seen on the way: ${[...seen].join(", ") || "none"}`);
  const torrents = await state(app);
  check(`${name}: every torrent keeps its folder, name, progress and state`, describe(torrents) === written);
  check(`${name}: destinations are the same`, JSON.stringify((await app.call("GET", "/state")).destinations) === destinations);
  const current = await app.call("GET", "/settings");
  const changed = Object.keys(settings).filter((key) => JSON.stringify(current[key]) !== JSON.stringify(settings[key]));
  check(`${name}: settings are the same`, changed.length === 0, changed.join() || undefined);
  check(`${name}: the library is not read again`, read < size / 1024 ** 2 / 2, `${read.toFixed(0)} of ${size / 1024 ** 2} MiB`);
  check(`${name}: no file was written`, dates(downloads) === disk);
}
step("2. first start of 0.7.0");
await open("0.7.0", "first start of 0.7.0");
await app.stop();
const now = numbers(home);
check("0.7.0 records the exact number of every folder and file", now.wrong.length === 0, `${now.files} records, ${now.large} above 2^53${now.wrong.length ? `; ${now.wrong.slice(0, 3).join("; ")}` : ""}`);

step("3. second start of 0.7.0, then the library is used");
await open("0.7.0", "second start of 0.7.0");
await app.call("PATCH", "/settings", { downloadLimit: 0 });
await app.call("POST", `/torrents/${partial.id}/resume`, {});
await app.call("POST", `/torrents/${partial.id}/peers`, { peer: partial.address }).catch(({ message }) => note(message));
check("the unfinished torrent completes", (await seeding(partial.id).catch(() => app.get(partial.id))).status === "seeding");
await app.call("PUT", `/torrents/${multi.id}/files/1`, { priority: "normal" });
await app.call("POST", `/torrents/${multi.id}/peers`, { peer: multi.address }).catch(({ message }) => note(message));
const ticked = await until(() => app.get(multi.id), ({ files }) => files.every(({ progress }) => progress === 1)).catch(() => app.get(multi.id));
await shot(app, "library-0.7.0");
await forms(app, "0.7.0", small.filename);
check("the unselected file downloads when it is ticked", ticked.files.every(({ progress }) => progress === 1), `${ticked.status} ${ticked.error}`);
await app.stop();
const same = (path, bytes) => existsSync(path) && Buffer.from(bytes).equals(readFileSync(path));
check(
  "every file has the right content",
  same(join(downloads, "films", big.filename), readFileSync(big.path)) &&
    same(join(downloads, "anime", small.filename), small.bytes) &&
    same(join(downloads, "films", partial.filename), partial.bytes) &&
    multi.files.every(({ bytes, path }) => same(join(downloads, "anime", path), bytes)) &&
    hybrid.files.every(({ bytes, path }) => same(join(downloads, "mixed", path), bytes)),
);

if (process.platform !== "win32") {
  step("4. hybrid download joined by a peer that names its port");
  for (const kind of ["v1", "v2"]) await joined("0.7.0", kind);
}

step("5. 0.6.5 opens the library again, for information");
try {
  const back = await start("0.6.5", home);
  await Bun.sleep(30_000);
  for (const { name, status, error, storageIssue } of await state(back)) note(`back in 0.6.5: ${name} ${status} ${error} ${storageIssue?.kind ?? "no issue"}`);
  await forms(back, "0.6.5", small.filename);
  await back.kill();
} catch (error) {
  note(`back in 0.6.5: ${error.message}`);
}

console.log(failures.length ? `PROBE FAILED: ${failures.join("; ")}` : "PROBE everything passed");
process.exit(failures.length ? 1 : 0);
