import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { versionedPeer } from "./new/tests/helpers/hybrid-peer.ts";
import { fixtureEngine, peer } from "./new/tests/helpers/peer.ts";
import parseTorrent from "./new/node_modules/parse-torrent/index.js";

const versions = { "0.6.1": join(import.meta.dir, "old"), "0.6.2": join(import.meta.dir, "new") };
const root = mkdtempSync(join(tmpdir(), "tofu-upgrade-"));
const failures = [];
let port = 21_000;

function check(name, ok, detail) {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail === undefined ? "" : `: ${detail}`}`);
  if (!ok) failures.push(name);
}
function note(text) {
  console.log(`     ${text}`);
}
async function until(read, ready, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await Bun.sleep(25);
  }
  throw new Error(`Timed out: ${JSON.stringify(last)?.slice(0, 1500)}`);
}
function readBytes(pid) {
  return Number(/^read_bytes: (\d+)/mu.exec(readFileSync(`/proc/${pid}/io`, "utf8"))[1]);
}
function dropCaches() {
  Bun.spawnSync(["sudo", "sh", "-c", "sync; echo 3 > /proc/sys/vm/drop_caches"]);
}

async function start(version, directory, { expectFrozen = false } = {}) {
  port += 1;
  const own = port;
  mkdirSync(join(directory, "state"), { recursive: true });
  const child = Bun.spawn(
    [process.execPath, "--preload", join(versions[version], "tests/helpers/preload.ts"), "src/server.ts", String(own), directory],
    {
      cwd: versions[version],
      env: {
        ...process.env,
        DATABASE_URL: join(directory, "state", "tofu.sqlite"),
        NODE_ENV: "development",
        TOFU_DISCOVERY: "0",
        TOFU_TAILSCALE_CLI: join(directory, "not-installed"),
      },
      stderr: Bun.file(join(directory, `${own}.err`)),
      stdout: Bun.file(join(directory, `${own}.out`)),
    },
  );
  const url = `http://127.0.0.1:${own}`;
  async function answers() {
    try {
      return (await fetch(`${url}/.well-known/tofu`, { signal: AbortSignal.timeout(1000) })).ok;
    } catch {
      return false;
    }
  }
  if (expectFrozen) {
    return {
      answers,
      child,
      async kill() {
        child.kill("SIGKILL");
        await child.exited;
      },
    };
  }
  await until(async () => (child.exitCode === null ? await answers() : "exited"), Boolean, 40);
  if (child.exitCode !== null) {
    throw new Error(`${version} did not start:\n${await Bun.file(join(directory, `${own}.err`)).text()}`);
  }
  async function call(method, path, body) {
    const response = await fetch(`${url}/api${path}`, {
      body: body instanceof FormData ? body : body && JSON.stringify(body),
      headers: body && !(body instanceof FormData) ? { "content-type": "application/json" } : {},
      method,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 500)}`);
    return text ? JSON.parse(text) : null;
  }
  return {
    call,
    child,
    async stop() {
      child.kill("SIGTERM");
      const code = await child.exited;
      check(`${version} stops cleanly`, code === 0, `exit code ${code}`);
    },
  };
}

const describe = (torrents) =>
  Object.fromEntries(
    torrents.map(({ destinationId, name, progress, id, status, error }) => [
      id,
      { destinationId, error, name, progress, status },
    ]),
  );
function marks(directory) {
  using db = new Database(join(directory, "state", "tofu.sqlite"));
  return Object.fromEntries(
    db
      .query("SELECT id, metadata, json_extract(value, '$.storageFiles') AS files FROM torrents")
      .all()
      .map(({ files, id, metadata }) => [
        id,
        {
          layers: Buffer.from(metadata ?? "", "base64").includes("12:piece layers"),
          verified: JSON.parse(files ?? "[]").map((file) => file.verified === true),
        },
      ]),
  );
}

/** Starts one version on the shared library and measures until every seed is ready and reads end. */
async function open(version, directory, seeds) {
  dropCaches();
  const started = performance.now();
  const app = await start(version, directory);
  const listening = performance.now() - started;
  await until(
    async () => (await app.call("GET", "/state")).torrents,
    (torrents) => seeds.every((id) => torrents.find((torrent) => torrent.id === id)?.status === "seeding"),
    120,
  );
  const seeding = performance.now() - started;
  let before = readBytes(app.child.pid);
  for (;;) {
    await Bun.sleep(3000);
    const now = readBytes(app.child.pid);
    if (now - before < 1024 * 1024) break;
    before = now;
  }
  note(
    `${version}: answers after ${Math.round(listening)} ms, every seed ready after ${Math.round(seeding)} ms, ${(readBytes(app.child.pid) / 1024 ** 2).toFixed(0)} MiB read`,
  );
  return { app, listening, read: readBytes(app.child.pid) / 1024 ** 2, seeding };
}

async function bigPeer(length, filename) {
  const directory = mkdtempSync(join(tmpdir(), "tofu-big-"));
  const path = join(directory, filename);
  const writer = Bun.file(path).writer();
  for (let left = length; left > 0; left -= 64 * 1024 * 1024) {
    writer.write(randomBytes(Math.min(left, 64 * 1024 * 1024)));
    await writer.flush();
  }
  await writer.end();
  const { engine, lease } = await fixtureEngine();
  const created = await engine.create_torrent({ created_by: "Upgrade proof", path, piece_length_bytes: 4 * 1024 * 1024 });
  if (created.error) throw created.error;
  const seed = await engine.start_seed({ listen_address: "127.0.0.1:0", source_path: path, torrent: created.data });
  if (seed.error) throw seed.error;
  const { data } = await until(() => engine.snapshot(seed.data), (result) => result.data?.listening && result.data.phase === "seeding", 180);
  const { infoHash } = await parseTorrent(created.data);
  return {
    filename,
    path,
    id: infoHash,
    magnet: `magnet:?xt=urn:btih:${infoHash}&x.pe=127.0.0.1:${data.bound_address.split(":").pop()}`,
    async [Symbol.asyncDispose]() {
      await engine.remove(seed.data);
      await lease.disposeAsync();
    },
  };
}

const sizeMiB = Number(process.env.SIZE_MIB ?? 4096);
await using big = await bigPeer(sizeMiB * 1024 * 1024, "Big film.mkv");
await using small = await peer(300_000, "Small.mkv");
await using partial = await peer(8 * 1024 * 1024, "Partial.mkv");
await using multi = await versionedPeer("v1", { "a.bin": 100_000, "b.bin": 200_000, "c.bin": 50_000 });
await using hybrid = await versionedPeer("hybrid", { "a.bin": 40_000, "b.bin": 200_000 });
const unknownMagnet = `magnet:?xt=urn:btih:${"ab".repeat(20)}&dn=Unknown`;

console.log("\n== 1. 0.6.1 writes the library");
const library = join(root, "library");
let app = await start("0.6.1", library);
const anime = await app.call("POST", "/destinations", { downloadPath: join(library, "anime"), name: "Anime" });
const mixed = await app.call("POST", "/destinations", { downloadPath: join(library, "mixed"), name: "Mixed" });
await app.call("PATCH", "/settings", { downloadLimit: 0 });
await app.call("POST", "/torrents", { paused: false, source: big.magnet });
await app.call("POST", "/torrents", { destinationId: anime.id, paused: false, source: small.magnet });
await app.call("POST", "/torrents", { paused: false, source: multi.magnet.replace(/&xt=urn:btmh:[0-9a-f]+/u, "") });
await app.call("POST", "/torrents", { paused: false, source: unknownMagnet });
await app.call("POST", "/torrents", { destinationId: mixed.id, paused: false, source: hybrid.magnet });
const status = (id) => app.call("GET", `/torrents/${id}`);
await until(() => status(big.id), (torrent) => torrent.status === "seeding", 300);
await until(() => status(small.id), (torrent) => torrent.status === "seeding");
await until(() => status(multi.id), (torrent) => torrent.status === "seeding");
await app.call("PATCH", "/settings", { downloadLimit: 512 * 1024 });
await app.call("POST", "/torrents", { paused: false, source: partial.magnet });
await until(() => status(partial.id), (torrent) => torrent.downloaded > 1024 * 1024 && torrent.progress < 1);
await app.call("POST", `/torrents/${partial.id}/pause`, {});
const failed = await until(() => status(hybrid.id), (torrent) => torrent.error !== null).catch(() => status(hybrid.id));
note(`hybrid torrent in 0.6.1: ${failed.status}, ${failed.error}`);
await Bun.sleep(2000);
const written = describe((await app.call("GET", "/state")).torrents);
const settings = await app.call("GET", "/settings");
await app.stop();
const seeds = [big.id, small.id, multi.id];
note(JSON.stringify(written, null, 1).replaceAll("\n", " "));

const ids = Object.keys(written).toSorted().join();
const without = (torrents) => {
  const { [hybrid.id]: _, ...rest } = describe(torrents);
  return JSON.stringify(Object.entries(rest).toSorted());
};
const expected = (() => {
  const { [hybrid.id]: _, ...rest } = written;
  return JSON.stringify(Object.entries(rest).toSorted());
})();
async function expectLibrary(name) {
  const { torrents } = await app.call("GET", "/state");
  check(`${name}: every torrent is there`, Object.keys(describe(torrents)).toSorted().join() === ids, `${torrents.length} torrents`);
  check(`${name}: names, folders, status and progress are the same`, without(torrents) === expected);
  if (without(torrents) !== expected) note(without(torrents));
  const current = await app.call("GET", "/settings");
  const changed = Object.keys(settings).filter((key) => JSON.stringify(current[key]) !== JSON.stringify(settings[key]));
  check(`${name}: the settings are the same`, changed.length === 0, changed.join() || undefined);
}
async function expectData(name) {
  const files = [
    [join(library, "anime", small.filename), small.bytes],
    ...multi.files.map((file) => [join(library, "downloads", file.path), file.bytes]),
  ];
  let same = Bun.spawnSync(["cmp", big.path, join(library, "downloads", big.filename)]).exitCode === 0;
  for (const [path, bytes] of files) {
    same &&= existsSync(path) && Buffer.compare(Buffer.from(await Bun.file(path).bytes()), Buffer.from(bytes)) === 0;
  }
  check(`${name}: the downloaded files are untouched`, same);
}

console.log("\n== 2. 0.6.1 starts again (what users have today)");
const today = await open("0.6.1", library, seeds);
({ app } = today);
await expectLibrary("0.6.1");
await app.stop();
check("0.6.1 reads the whole library at each start", today.read > sizeMiB);

console.log("\n== 3. First start of 0.6.2");
const first = await open("0.6.2", library, seeds);
({ app } = first);
await expectLibrary("0.6.2, first start");
check("the first start checks the library once", first.read > sizeMiB);
const repaired = await until(() => status(hybrid.id), (torrent) => torrent.status === "seeding", 30).catch(() => status(hybrid.id));
check("the hybrid torrent that 0.6.1 could not start now seeds", repaired.status === "seeding", repaired.error ?? undefined);
await Bun.sleep(2000);
await app.stop();
await expectData("0.6.2");
note(JSON.stringify(marks(library)));
check("the finished torrents are recorded as checked", seeds.every((id) => marks(library)[id].verified.every(Boolean)));

console.log("\n== 4. Second start of 0.6.2");
const second = await open("0.6.2", library, [...seeds, hybrid.id]);
({ app } = second);
await expectLibrary("0.6.2, second start");
check("the second start does not read the library again", second.read < sizeMiB / 4, `${second.read.toFixed(0)} MiB`);
await app.stop();
cpSync(join(library, "state"), join(root, "state-0.6.2"), { recursive: true });

console.log("\n== 5. 0.6.1 opens the library written by 0.6.2");
const back = await open("0.6.1", library, seeds);
({ app } = back);
await expectLibrary("back to 0.6.1");
await Bun.sleep(3000);
const old = await status(hybrid.id);
note(`hybrid torrent back in 0.6.1: ${old.status}, progress ${old.progress}, ${old.error}`);
await app.stop();
await expectData("back to 0.6.1");
check("the files of the hybrid torrent are still on disk", hybrid.files.every((file) => existsSync(join(library, "mixed", file.path))));
note(JSON.stringify(marks(library)));

console.log("\n== 6. 0.6.2 again after 0.6.1");
const again = await open("0.6.2", library, seeds);
({ app } = again);
await expectLibrary("0.6.2 again");
const recovered = await until(() => status(hybrid.id), (torrent) => torrent.status === "seeding", 30).catch(() => status(hybrid.id));
check("the hybrid torrent seeds again", recovered.status === "seeding", recovered.error ?? undefined);
await app.call("POST", `/torrents/${partial.id}/resume`, {});
await app.call("PATCH", "/settings", { downloadLimit: 0 });
const finished = await until(() => status(partial.id), (torrent) => torrent.status === "seeding", 30).catch(() => status(partial.id));
check("the unfinished torrent resumes and completes", finished.status === "seeding", finished.error ?? undefined);
await app.stop();
await expectData("0.6.2 again");

console.log("\n== 7. A malformed .torrent in a watched folder");
const watched = join(root, "watched");
app = await start("0.6.1", watched);
await app.call("PUT", "/destinations/default", { autoAddTorrentFiles: true, downloadPath: join(watched, "downloads"), name: "Downloads" });
await app.stop();
await Bun.write(join(watched, "downloads", "a-malformed.torrent"), "d1:al-3:e");
await Bun.write(join(watched, "downloads", "small.torrent"), small.torrentFile);
await Bun.sleep(1500);
for (const attempt of ["first", "second"]) {
  const frozen = await start("0.6.1", watched, { expectFrozen: true });
  await Bun.sleep(20_000);
  const replies = await frozen.answers();
  check(`0.6.1 does not answer 20 s after its ${attempt} start`, !replies);
  await frozen.kill();
}
const repairedStart = performance.now();
app = await start("0.6.2", watched);
note(`0.6.2 answers after ${Math.round(performance.now() - repairedStart)} ms in the same folder`);
await until(async () => (await app.call("GET", "/state")).torrents, (torrents) => torrents.some((torrent) => torrent.id === small.id), 30);
check("0.6.2 starts and adds the other file", true);
check("0.6.2 leaves the malformed file where it is", existsSync(join(watched, "downloads", "a-malformed.torrent")));
await app.stop();

console.log(`\nSUMMARY library ${sizeMiB} MiB, cold disk cache`);
for (const [name, run] of Object.entries({ "0.6.1": today, "0.6.2 first start": first, "0.6.2 second start": second, "0.6.1 after 0.6.2": back, "0.6.2 after 0.6.1": again })) {
  console.log(`SUMMARY ${name}: seeding after ${Math.round(run.seeding)} ms, ${run.read.toFixed(0)} MiB read`);
}
console.log(failures.length ? `\nFAILED: ${failures.join("; ")}` : "\nEverything passed");
process.exitCode = failures.length ? 1 : 0;
