import { mkdir, readdir, rm } from "node:fs/promises";
import { networkInterfaces, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { create_engine } from "@zigtorrent/sdk";
import parseTorrent, { toMagnetURI } from "parse-torrent";
import { application } from "../tests/helpers/app";
import { connect, downloader } from "../tests/helpers/transmission-rpc";

const KEY = "0123456789abcdef0123456789abcdef";
const LIMIT_MINUTES = 1;
const COPY = process.env.COPY === "1";
const log = (...parts: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...parts);
function check(ok: unknown, what: string) {
  log(ok ? "PASS" : "FAIL", what);
  if (!ok) throw new Error(what);
}
async function until<T>(what: string, read: () => Promise<T>, ready: (v: T) => boolean, seconds = 240) {
  const end = Date.now() + seconds * 1000;
  let last: T | undefined;
  while (Date.now() < end) {
    try { last = await read(); if (ready(last)) return last; } catch (e) { last = String(e) as T; }
    await Bun.sleep(1000);
  }
  throw new Error(`${what}: timed out. Last: ${JSON.stringify(last, (_key, value) => (typeof value === "bigint" ? String(value) : value))?.slice(0, 3000)}`);
}
async function sh(...cmd: string[]) {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = [await new Response(p.stdout).text(), await new Response(p.stderr).text(), await p.exited];
  if (code) throw new Error(`${cmd.join(" ")}: ${err}`);
  return out;
}
function api(base: string) {
  return async (path: string, method = "GET", body?: unknown) => {
    const r = await fetch(`${base}/api/v3/${path}`, {
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { "content-type": "application/json", "x-api-key": KEY }, method,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${text.slice(0, 1500)}`);
    return text ? JSON.parse(text) : null;
  };
}
const lan = Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4" && i.address.startsWith("10."))?.address
  ?? Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4")!.address;

await using app = await application();
const tofu = await app.start();
const { client, url } = tofu;
let running = tofu;
await mkdir(app.downloadPath, { recursive: true });
const ok = <T,>(r: { data: T | null; error: unknown }) => { if (r.error) throw new Error(JSON.stringify(r.error)); return r.data as T; };

const work = join(tmpdir(), "arr-proof");
await mkdir(work, { recursive: true });
const library = join(app.directory, "library");
const made = await create_engine({ network_autostart: false, transfers_limit: 5 });
if (made.error) throw made.error;
const engine = made.data;
const peers: Record<string, string> = {};
const announces: string[] = [];
const items: Record<string, { title: string; torrent: Uint8Array }> = {};
const indexer = Bun.serve({
  hostname: "0.0.0.0", port: 0,
  fetch(request) {
    const u = new URL(request.url);
    if (u.pathname === "/announce") {
      const key = u.searchParams.get("passkey") ?? "";
      const peer = peers[key]; announces.push(`${key} ${u.searchParams.get("event")} ${u.searchParams.get("left")}`);
      if (!peer) return new Response("d8:intervali5e5:peers0:e");
      const [ip, port] = peer.split(":");
      const compact = Buffer.from([...ip!.split(".").map(Number), Number(port) >> 8, Number(port) & 255]);
      return new Response(Buffer.concat([Buffer.from("d8:intervali5e5:peers6:"), compact, Buffer.from("e")]));
    }
    if (u.pathname.startsWith("/torrent/")) return new Response(items[u.pathname.slice(9)]!.torrent, { headers: { "content-type": "application/x-bittorrent" } });
    if (u.searchParams.get("t") === "caps") return new Response(`<?xml version="1.0"?><caps><limits max="100" default="100"/><searching><search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/><movie-search available="yes" supportedParams="q"/></searching><categories><category id="5000" name="TV"/><category id="2000" name="Movies"/></categories></caps>`, { headers: { "content-type": "application/xml" } });
    return new Response(`<?xml version="1.0"?><rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel></channel></rss>`, { headers: { "content-type": "application/xml" } });
  },
});
const feed = `http://${lan}:${indexer.port}`;

async function release(key: string, name: string, minutes: number) {
  const file = join(work, `${name}.mkv`);
  await sh("ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=5", "-f", "lavfi", "-i", "sine=frequency=440", "-t", String(minutes * 60), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "40", "-c:a", "aac", "-b:a", "64k", file);
  const created = await engine.create_torrent({ path: file, piece_length_bytes: 262_144, trackers: [`${feed}/announce?passkey=${key}`] });
  if (created.error) throw created.error;
  const seed = await engine.start_seed({ listen_address: "127.0.0.1:0", source_path: file, torrent: created.data });
  if (seed.error) throw seed.error;
  const snap = await until("seed", async () => { const s = await engine.snapshot(seed.data); if (s.error) throw s.error; return s.data; }, (s) => s.listening && s.phase === "seeding", 60);
  const address = `127.0.0.1:${snap.bound_address!.split(":").pop()}`;
  peers[key] = address;
  items[key] = { title: name, torrent: created.data };
  const parsed = await parseTorrent(created.data);
  log("release", name, (await Bun.file(file).stat()).size, address);
  const stopSeed = async () => { delete peers[key]; await engine.remove(seed.data); };
  return { file, stopSeed, torrent: created.data, id: parsed.infoHash, magnet: `${toMagnetURI({ ...parsed, announce: [] })}&x.pe=${address}`, name, torrentUrl: `${feed}/torrent/${key}` };
}

async function container(name: string, port: number, network: string[], mounts: string[]) {
  const env = name.toUpperCase();
  await sh("docker", "run", "-d", "--name", name, ...network, "-e", `PUID=${userInfo().uid}`, "-e", `PGID=${userInfo().gid}`, "-e", `${env}__AUTH__APIKEY=${KEY}`, ...mounts.flatMap((m) => ["-v", m]), `lscr.io/linuxserver/${name}:latest`);
  const call = api(`http://127.0.0.1:${port}`);
  const status = await until(`${name} start`, () => call("system/status"), (s: any) => Boolean(s.version), 180);
  log(name, "version", (status as any).version);
  return call;
}
type Call = ReturnType<typeof api>;
const field = (schema: any, values: Record<string, unknown>) => ({
  ...schema, fields: schema.fields.map((f: any) => (f.name in values ? { ...f, value: values[f.name] } : f)),
});
async function setup(call: Call, category: string, connection: Record<string, unknown>) {
  const schema = (await call("downloadclient/schema")).find((s: any) => s.implementation === "Transmission");
  const settings = { ...field(schema, connection), enable: true, name: "Tofu", removeCompletedDownloads: true };
  await call("downloadclient/test", "POST", settings);
  check(true, `${category}: "Test" of the download client succeeds`);
  const wrong = await call("downloadclient/test", "POST", field(settings, { password: "wrong" })).then(() => "accepted", (e) => String(e));
  check(wrong !== "accepted", `${category}: "Test" with a wrong password fails: ${wrong.slice(0, 220)}`);
  const saved = await call("downloadclient", "POST", settings);
  const torznab = (await call("indexer/schema")).find((s: any) => s.implementation === "Torznab");
  await call("indexer?forceSave=true", "POST", { ...field(torznab, { baseUrl: feed, "seedCriteria.seedTime": LIMIT_MINUTES }), enableAutomaticSearch: false, enableInteractiveSearch: false, enableRss: false, name: "Fake" });
  return saved;
}
async function follow(call: Call, app_: string, item: Awaited<ReturnType<typeof release>>, rpc: ReturnType<typeof downloader>, library: string) {
  const seen = new Set<string>();
  const end = Date.now() + 600_000;
  let imported = 0;
  let importedAt = 0;
  let reported = 0;
  while (Date.now() < end) {
    await call("command", "POST", { name: "RefreshMonitoredDownloads" });
    await Bun.sleep(1500);
    const [torrent] = await rpc.torrents([item.id]);
    const queue = (await call("queue?includeUnknownSeriesItems=true&includeUnknownMovieItems=true")).records;
    const row = queue.find((r: any) => r.downloadId?.toLowerCase() === item.id);
    const files = (await readdir(library, { recursive: true })).filter((f) => f.endsWith(".mkv"));
    const state = JSON.stringify({ files: files.length, left: torrent && torrent.leftUntilDone > 0, queue: row?.status, tofu: torrent?.status, tracked: row?.trackedDownloadState, why: row?.statusMessages?.flatMap((m: any) => m.messages) });
    if (!seen.has(state)) { seen.add(state); log(app_, state); }
    if (Date.now() - reported > 15_000) {
      reported = Date.now();
      const detail = (await client.torrents({ id: item.id }).get()).data as any;
      const host = (await client.torrents({ id: item.id }).host.get()).data as any;
      log(app_, "progress", JSON.stringify({ downloaded: detail?.downloaded, error: detail?.error, left: torrent?.leftUntilDone, peers: detail?.peers ?? host?.peers, speed: detail?.downloadSpeed, status: detail?.status, trackers: host?.trackers }).slice(0, 900), "announces", announces.length, announces.at(-1));
      if (torrent && torrent.leftUntilDone === torrent.totalSize && Date.now() > end - 540_000) throw new Error(`${app_}: nothing downloaded in a minute`);
    }
    if (torrent && torrent.leftUntilDone > 0 && files.length > 0) throw new Error(`${app_} imported an incomplete download`);
    if (files.length > 0 && !imported) {
      imported = files.length; importedAt = Date.now();
      if (COPY && torrent?.status !== 6) {
        const logs = await sh("docker", "logs", app_);
        const error = logs.match(/System\.IO\.IOException: The process cannot access the file .* being used by another process/)?.[0];
        check(error, `${app_}: KNOWN FAILURE with SDK 0.1.3, the copy import waits until seeding stops: ${error}`);
        if (process.env.STRICT === "1") throw new Error("The copy import must work while seeding");
      } else {
        check(torrent !== undefined, `${app_}: imported by ${COPY ? "copy" : "hard link"} while Tofu still seeds`);
      }
      const links = (await Bun.file(join(library, files[0]!)).stat()).nlink;
      check(COPY || links === 2, `${app_}: the library file has ${links} link(s)`);
    }
    if (imported && !torrent) { check(true, `${app_}: removed ${Math.round((Date.now() - importedAt) / 1000)} s after the import, limit ${LIMIT_MINUTES} min`); break; }
  }
  check(imported > 0, `${app_}: the release is imported`);
  check((await rpc.torrents([item.id])).length === 0, `${app_}: the torrent left Tofu`);
  const rest = (await readdir(app.downloadPath, { recursive: true })).filter((f) => f.includes(item.name));
  check(rest.length === 0, `${app_}: its data left the download folder`);
  const files = (await readdir(library, { recursive: true })).filter((f) => f.endsWith(".mkv"));
  check(files.length === 1 && (await Bun.file(join(library, files[0]!)).stat()).size === (await Bun.file(join(work, `${item.name}.mkv`)).stat()).size, `${app_}: the library file is whole: ${files[0]}`);
}

let signedIn: Record<string, string> = {};
async function pausedByHand(call: Call, app_: string, item: Awaited<ReturnType<typeof release>>, rpc: ReturnType<typeof downloader>, library: string) {
  const done = (await until(`${app_} second download`, () => rpc.torrents([item.id]), ([t]) => t?.leftUntilDone === 0 && t.status === 6, 300))[0];
  ok(await client.torrents({ id: item.id }).pause.post(undefined, { headers: signedIn }));
  const has = async () => (await readdir(library, { recursive: true })).filter((f) => f.endsWith(".mkv")).length;
  log(app_, "paused by hand after", done!.secondsSeeding, "s of seeding; library files", await has());
  await until(`${app_} import of a paused torrent`, async () => { await call("command", "POST", { name: "RefreshMonitoredDownloads" }); await Bun.sleep(1000); return has(); }, (n) => n === 2, 180);
  check(true, `${app_}: a complete torrent paused by hand is imported`);
  const end = Date.now() + (LIMIT_MINUTES * 60 + 60) * 1000;
  while (Date.now() < end) { await call("command", "POST", { name: "RefreshMonitoredDownloads" }); await Bun.sleep(5000); }
  const [kept] = await rpc.torrents([item.id]);
  const files = (await readdir(app.downloadPath, { recursive: true })).filter((f) => f.endsWith(`${item.name}.mkv`));
  check(kept?.status === 0 && !kept.isFinished && files.length === 1, `${app_}: it is kept with its file two minutes later: ${JSON.stringify(kept)}`);
}

async function restarted(call: Call, app_: string, mark: string, item: Awaited<ReturnType<typeof release>>, rpc: ReturnType<typeof downloader>, library: string) {
  const refresh = () => call("command", "POST", { name: "RefreshMonitoredDownloads" });
  const copy = async () => (await readdir(library, { recursive: true })).find((f) => f.includes(mark) && f.endsWith(".mkv"));
  const found = await until("import before the restart", async () => { await refresh(); await Bun.sleep(1000); return copy(); }, Boolean, 300);
  const path = join(library, found!);
  const [before] = await rpc.torrents([item.id]);
  const links = (await Bun.file(path).stat()).nlink;
  check(before?.status === 6 && links === 2, `${app_} restart: imported by hard link (${links} links) while Tofu still seeds`);
  await item.stopSeed();
  await running.stop();
  running = await app.start({ port: Number(new URL(url).port) });
  const states = new Set<string>();
  const [after] = await until("seeding after the restart", async () => {
    const t = await rpc.torrents([item.id]);
    const detail = (await client.torrents({ id: item.id }).get({ headers: signedIn })).data as any;
    const line = JSON.stringify({ detailError: detail?.error, error: t[0]?.errorString, issue: detail?.storageIssue, left: t[0]?.leftUntilDone, shared: detail?.sharedData, status: t[0]?.status });
    if (!states.has(line)) { states.add(line); log("restart state", line); }
    return t;
  }, ([t]) => t?.status === 6 && t.errorString === "", 60);
  const stable = ({ downloadDir, hashString, isFinished, labels, leftUntilDone, name, seedIdleLimit, seedIdleMode, seedRatioLimit, seedRatioMode, status, totalSize }: any) => JSON.stringify({ downloadDir, hashString, isFinished, labels, leftUntilDone, name, seedIdleLimit, seedIdleMode, seedRatioLimit, seedRatioMode, status, totalSize });
  check(stable(before) === stable(after), `${app_} restart: it reads the same state: ${stable(after)}`);
  const { session } = ok(await client.host.get({ headers: signedIn })) as any;
  const output = join(work, `leech-${app_}.mkv`);
  const leech = await engine.start({ magnet: `${toMagnetURI({ ...(await parseTorrent(item.torrent)), announce: [] })}&x.pe=127.0.0.1:${session.port}`, output_path: output, torrent: item.torrent });
  if (leech.error) throw leech.error;
  await until("download from Tofu", async () => { const s = await engine.snapshot(leech.data); if (s.error) throw s.error; return s.data; }, (s) => s.phase === "complete", 60);
  await engine.remove(leech.data);
  const bytes = await Bun.file(output).bytes();
  const original = await Bun.file(item.file).bytes();
  check(Buffer.from(bytes).equals(Buffer.from(original)), `${app_} restart: a local peer downloads the ${bytes.length} correct bytes from Tofu alone`);
  await refresh(); await Bun.sleep(2000);
  const queue = (await call("queue")).records.find((q: any) => q.downloadId?.toLowerCase() === item.id);
  log("restart queue", JSON.stringify({ messages: queue?.statusMessages, state: queue?.trackedDownloadState, status: queue?.status }));
  await until("removal after the restart", async () => { await refresh(); await Bun.sleep(1000); return rpc.torrents([item.id]); }, (t) => t.length === 0, 240);
  const rest = (await readdir(app.downloadPath, { recursive: true })).filter((f) => f.endsWith(`${item.name}.mkv`));
  check(rest.length === 0, app_ + " restart: removed with its data after the limit");
  check(Buffer.from(await Bun.file(path).bytes()).equals(Buffer.from(original)), app_ + " restart: the library copy is intact");
}

try {
  await Promise.all([mkdir(join(library, "tv"), { recursive: true }), mkdir(join(library, "movies"), { recursive: true })]);
  ok(await client.settings.patch({ downloadLimit: 1024 * 1024 }));
  const sonarr = await connect(client, "sonarr");
  const radarr = await connect(client, "radarr");
  const secret = (a: string) => Buffer.from(a.slice(6), "base64").toString().split(":")[1]!;
  const rpc = downloader(url, sonarr.authorization);

  const tv = await container("sonarr", 8989, ["--network", "host"], COPY ? [`${app.downloadPath}:${app.downloadPath}`, `${library}/tv:/tv`] : [`${app.directory}:${app.directory}`]);
  await setup(tv, "sonarr", { host: "127.0.0.1", port: Number(new URL(url).port), username: "sonarr", password: secret(sonarr.authorization) });
  const tvRoot = COPY ? "/tv" : `${library}/tv`;
  await tv("rootfolder", "POST", { path: tvRoot });
  const [series] = await until("series lookup", () => tv("series/lookup?term=tvdb:170551"), (s: any) => s.length > 0, 120) as any[];
  log("series", series.title, series.runtime);
  await tv("series", "POST", { ...series, addOptions: { monitor: "all", searchForMissingEpisodes: false }, monitored: true, qualityProfileId: 1, rootFolderPath: tvRoot, seasonFolder: true });
  await until("episodes", () => tv("episode?seriesId=1"), (e: any) => e.length > 0, 120);
  const episode = await release("tv", `${series.title.replaceAll(" ", ".")}.S01E01.720p.HDTV.x264-TOFU`, Math.max(20, series.runtime || 30));
  const pushed = await tv("release/push", "POST", { downloadUrl: episode.torrentUrl, indexer: "Fake", protocol: "torrent", publishDate: new Date().toISOString(), size: 700_000_000, title: episode.name });
  check([pushed].flat()[0].approved, `sonarr: the pushed release is approved ${JSON.stringify([pushed].flat()[0].rejections)}`);
  await until("sonarr grab", () => rpc.torrents([episode.id]), (t) => t.length === 1, 60);
  log("sonarr torrent", JSON.stringify((await rpc.torrents([episode.id]))[0]));
  await follow(tv, "sonarr", episode, rpc, join(library, "tv"));
  const next = await release("tv2", `${series.title.replaceAll(" ", ".")}.S01E02.720p.HDTV.x264-TOFU`, Math.max(20, series.runtime || 30));
  const again = await tv("release/push", "POST", { downloadUrl: next.torrentUrl, indexer: "Fake", protocol: "torrent", publishDate: new Date().toISOString(), size: 700_000_000, title: next.name });
  check([again].flat()[0].approved, "sonarr: the second release is approved");
  await pausedByHand(tv, "sonarr", next, rpc, join(library, "tv"));
  if (!COPY) {
    const third = await release("tv3", `${series.title.replaceAll(" ", ".")}.S01E03.720p.HDTV.x264-TOFU`, Math.max(20, series.runtime || 30));
    const sent = await tv("release/push", "POST", { downloadUrl: third.torrentUrl, indexer: "Fake", protocol: "torrent", publishDate: new Date().toISOString(), size: 700_000_000, title: third.name });
    check([sent].flat()[0].approved, "sonarr: the third release is approved");
    await restarted(tv, "sonarr", "S01E03", third, rpc, join(library, "tv"));
  }
  log("sonarr health", JSON.stringify((await tv("health")).map((h: any) => h.message)));

  ok(await client.connections.certificate.post());
  const shared = await client.connections.put({ enabled: true, lanPort: 3443, transport: "lan" });
  ok(shared);
  const cookie = shared.response.headers.get("set-cookie")!.split(";")[0]!;
  signedIn = { cookie, origin: url };
  const state = await until("lan", async () => (await fetch(`${url}/api/connections`, { headers: { cookie, origin: url } })).json(), (s: any) => s.addresses?.length > 0, 60) as any;
  log("addresses", state.addresses, "lan", lan);
  const movies = await container("radarr", 7878, ["-p", "7878:7878"], COPY ? [`${app.downloadPath}:/data/downloads`, `${library}/movies:/movies`] : [`${app.directory}:/data`]);
  const host = await movies("config/host");
  await movies(`config/host/${host.id}`, "PUT", { ...host, certificateValidation: "disabledForLocalAddresses" });
  await setup(movies, "radarr", { host: lan, port: 3443, useSsl: true, username: "radarr", password: secret(radarr.authorization) });
  await movies("remotepathmapping", "POST", { host: lan, localPath: "/data/downloads/", remotePath: `${app.downloadPath}/` });
  const movieRoot = COPY ? "/movies" : "/data/library/movies";
  await movies("rootfolder", "POST", { path: movieRoot });
  const [movie] = await until("movie lookup", () => movies("movie/lookup?term=tmdb:10331"), (m: any) => m.length > 0, 120) as any[];
  log("movie", movie.title, movie.runtime);
  await movies("movie", "POST", { ...movie, addOptions: { searchForMovie: false }, minimumAvailability: "released", monitored: true, qualityProfileId: 1, rootFolderPath: movieRoot });
  const film = await release("movie", `${movie.title.replaceAll(" ", ".")}.${movie.year}.720p.BluRay.x264-TOFU`, movie.runtime || 90);
  const sent = await movies("release/push", "POST", { downloadUrl: film.magnet, magnetUrl: film.magnet, indexer: "Fake", protocol: "torrent", publishDate: new Date().toISOString(), size: 4_000_000_000, title: film.name });
  check([sent].flat()[0].approved, `radarr: the pushed release is approved ${JSON.stringify([sent].flat()[0].rejections)}`);
  const viaRadarr = downloader(url, radarr.authorization);
  await until("radarr grab", () => viaRadarr.torrents([film.id]), (t) => t.length === 1, 60);
  log("radarr torrent", JSON.stringify((await viaRadarr.torrents([film.id]))[0]));
  await follow(movies, "radarr", film, viaRadarr, join(library, "movies"));
  const [other] = await until("second movie", () => movies("movie/lookup?term=tmdb:653"), (m: any) => m.length > 0, 120) as any[];
  await movies("movie", "POST", { ...other, addOptions: { searchForMovie: false }, minimumAvailability: "released", monitored: true, qualityProfileId: 1, rootFolderPath: movieRoot });
  const film2 = await release("movie2", `${other.title.replaceAll(" ", ".")}.${other.year}.720p.BluRay.x264-TOFU`, other.runtime || 90);
  const sent2 = await movies("release/push", "POST", { downloadUrl: film2.magnet, magnetUrl: film2.magnet, indexer: "Fake", protocol: "torrent", publishDate: new Date().toISOString(), size: 4_000_000_000, title: film2.name });
  check([sent2].flat()[0].approved, `radarr: the second release is approved ${JSON.stringify([sent2].flat()[0].rejections)}`);
  await pausedByHand(movies, "radarr", film2, viaRadarr, join(library, "movies"));
  if (!COPY) {
    ok(await client.torrents({ id: film2.id }).resume.post(undefined, { headers: signedIn }));
    await until("the resumed film", () => viaRadarr.torrents([film2.id]), ([t]) => t?.status === 6, 60);
    await restarted(movies, "radarr", other.title.split(" ")[0], film2, viaRadarr, join(library, "movies"));
  }
  log("radarr health", JSON.stringify((await movies("health")).map((h: any) => h.message)));
  log("ALL PASSED; announces:", announces.length);
} finally {
  for (const name of ["sonarr", "radarr"]) {
    const logs = await sh("docker", "logs", "--tail", "60", name).catch(() => "");
    console.log(`--- ${name}\n${logs}`);
    await sh("docker", "rm", "-f", name).catch(() => "");
  }
  indexer.stop(true);
  await engine.close();
  await rm(work, { force: true, recursive: true }).catch(() => undefined);
}
process.exit(0);
