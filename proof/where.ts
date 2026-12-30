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
const pieceBytes = Number(process.argv[3]) * 1024;
const MiB = 1024 * 1024;
const size = 96 * MiB;
const source = 2 * MiB;
const directory = await mkdtemp(join(tmpdir(), "playback-"));
const bytes = randomBytes(size);
const path = join(directory, "Film.mkv");
await Bun.write(path, bytes);
const { engine, lease } = await fixtureEngine();
const created = await engine.create_torrent({ created_by: "measure", path, piece_length_bytes: pieceBytes });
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
  const map = async () => success(await torrent.get()).pieceMap;
  const play = async (name: string, offset: number, seconds: number) => {
    let position = offset;
    let playing = true;
    const landed = { ahead: 0, before: 0, later: 0 };
    let known = await map();
    const watch = (async () => {
      while (playing) {
        await Bun.sleep(250);
        const now = await map();
        const bin = size / now.length;
        const first = Math.floor(position / bin);
        const last = Math.floor((position + 20 * MiB) / bin);
        for (const [index, value] of now.entries()) {
          const grown = (value - (known[index] ?? 0)) * bin;
          if (index > last) landed.later += grown;
          else if (index < first) landed.before += grown;
          else landed.ahead += grown;
        }
        known = now;
      }
    })();
    const began = performance.now();
    const waits: number[] = [];
    for (let second = 0; second < seconds; second += 4) {
      position = offset + second * MiB;
      waits.push((await get(`bytes=${position}-${position + 4 * MiB - 1}`)).first);
      await Bun.sleep(Math.max(0, began + second * 1000 + 2000 - performance.now()));
    }
    playing = false;
    await watch;
    const mib = (value: number) => (value / MiB).toFixed(1);
    console.log(`WHERE ${label} | ${name} | pieces of ${pieceBytes / 1024} KiB | ${((performance.now() - began) / 1000).toFixed(0)} s | finished in the range or the 16 MiB after it ${mib(landed.ahead)} MiB, before it ${mib(landed.before)}, further ${mib(landed.later)} | waits ${waits.map((wait) => wait.toFixed(0)).join("/")} ms`);
  };
  await play("start", 0, 24);
  await play("seek", 50 * MiB, 24);
}
await engine.remove(seed.data);
await lease.disposeAsync();
await rm(directory, { force: true, recursive: true });
process.exit(0);
