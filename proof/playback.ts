import { mkdtemp, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parseTorrent, { toMagnetURI } from "parse-torrent";
import { application } from "../tests/helpers/app";
import { success } from "../tests/helpers/assert";
import { fixtureEngine } from "../tests/helpers/peer";
import { waitFor } from "../tests/helpers/poll";

const label = process.argv[2];
const MiB = 1024 * 1024;
const size = 96 * MiB;
const bitrate = MiB;
const source = 2 * bitrate;
const directory = await mkdtemp(join(tmpdir(), "playback-"));
const bytes = randomBytes(size);
const path = join(directory, "Film.mkv");
await Bun.write(path, bytes);
const { engine, lease } = await fixtureEngine();
const created = await engine.create_torrent({ created_by: "measure", path, piece_length_bytes: MiB });
if (created.error) throw created.error;
const seed = await engine.start_seed({ listen_address: "127.0.0.1:0", source_path: path, torrent: created.data });
if (seed.error) throw seed.error;
const bound = await waitFor(async () => { const r = await engine.snapshot(seed.data); if (r.error) throw r.error; return r.data; }, (s) => s.listening && s.phase === "seeding");
const parsed = await parseTorrent(created.data);
const magnet = `${toMagnetURI(parsed)}&x.pe=127.0.0.1:${bound.bound_address?.split(":").pop()}`;
{
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: source }));
  success(await client.torrents.post({ paused: false, source: magnet }));
  const torrent = client.torrents({ id: parsed.infoHash });
  await waitFor(async () => success(await torrent.get()), (t) => (t.progress ?? 0) > 0);
  const get = async (range: string) => {
    const started = performance.now();
    const response = await fetch(`${url}/api/torrents/${parsed.infoHash}/files/0/stream/Film.mkv`, { headers: { range } });
    if (response.status !== 206 || !response.body) throw new Error(`${response.status} ${await response.text()}`);
    const reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    let first = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      first ||= performance.now() - started;
      parts.push(value);
    }
    const body = Buffer.concat(parts);
    const from = Number(/^bytes=(\d+)/u.exec(range)?.[1]);
    if (!body.equals(bytes.subarray(from, from + body.length))) throw new Error(`WRONG BYTES at ${from}`);
    return { first, length: body.length };
  };
  const ahead = async (offset: number) => {
    const { pieceMap } = success(await torrent.get());
    let piece = Math.floor(offset / size * pieceMap.length);
    const from = piece;
    while (pieceMap[piece] === 1) piece += 1;
    return Math.round((piece - from) * size / pieceMap.length / MiB);
  };
  const play = async (name: string, offset: number, seconds: number) => {
    const first = (await get(`bytes=${offset}-${offset + MiB - 1}`)).first;
    let clock = performance.now();
    let stalls = 0;
    let stalled = 0;
    let slowest = 0;
    const reserve: number[] = [];
    for (let second = 1; second < seconds; second += 1) {
      const early = clock - performance.now() - 10_000;
      if (early > 0) await Bun.sleep(early);
      const from = offset + second * MiB;
      const took = (await get(`bytes=${from}-${from + MiB - 1}`)).first;
      slowest = Math.max(slowest, took);
      clock += 1000;
      const late = performance.now() - clock;
      if (late > 0) { stalls += 1; stalled += late; clock += late; }
      if (second % 5 === 0) reserve.push(await ahead(from + MiB));
    }
    console.log(`PLAY ${label} | ${name} | first byte ${first.toFixed(0)} ms | ${seconds} s played | stalls ${stalls}, ${stalled.toFixed(0)} ms | slowest later request ${slowest.toFixed(0)} ms | MiB ready ahead every 5 s ${reserve.join("/")}`);
  };
  await play("start", 0, 20);
  await play("seek", 60 * MiB, 20);
}
{
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: source }));
  success(await client.torrents.post({ paused: false, source: magnet }));
  const torrent = client.torrents({ id: parsed.infoHash });
  await waitFor(async () => success(await torrent.get()), (t) => (t.progress ?? 0) > 0);
  for (const range of ["bytes=0-", `bytes=${60 * MiB}-`]) {
    const started = performance.now();
    const response = await fetch(`${url}/api/torrents/${parsed.infoHash}/files/0/stream/Film.mkv`, { headers: { range } });
    const reader = response.body?.getReader();
    await reader?.read();
    console.log(`OPEN ${label} | ${range} | ${response.status} ${response.headers.get("content-range")} | first byte ${(performance.now() - started).toFixed(0)} ms`);
    await reader?.cancel();
  }
}
await engine.remove(seed.data);
await lease.disposeAsync();
await rm(directory, { force: true, recursive: true });
process.exit(0);
