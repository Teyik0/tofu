import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import parseTorrent, { toMagnetURI } from "parse-torrent";
import { application } from "../tests/helpers/app";
import { success } from "../tests/helpers/assert";
import { fixtureEngine } from "../tests/helpers/peer";
import { waitFor } from "../tests/helpers/poll";

const label = process.argv[2];
const MiB = 1024 * 1024;
const directory = await mkdtemp(join(tmpdir(), "limits-"));
const path = join(directory, "Film.mkv");
await Bun.write(path, randomBytes(96 * MiB));
const { engine, lease } = await fixtureEngine();
const created = await engine.create_torrent({ created_by: "measure", path, piece_length_bytes: MiB });
if (created.error) throw created.error;
const seed = await engine.start_seed({ listen_address: "127.0.0.1:0", source_path: path, torrent: created.data });
if (seed.error) throw seed.error;
const bound = await waitFor(async () => { const r = await engine.snapshot(seed.data); if (r.error) throw r.error; return r.data; }, (s) => s.listening && s.phase === "seeding");
const parsed = await parseTorrent(created.data);
const magnet = `${toMagnetURI(parsed)}&x.pe=127.0.0.1:${bound.bound_address?.split(":").pop()}`;
const stream = `/api/torrents/${parsed.infoHash}/files/0/stream/Film.mkv`;
const seconds = (from: number) => ((performance.now() - from) / 1000).toFixed(1);
{
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: 8 * MiB }));
  success(await client.torrents.post({ paused: false, source: magnet }));
  const torrent = client.torrents({ id: parsed.infoHash as string });
  await waitFor(async () => success(await torrent.get()), (t) => t.pieceMap.length > 0 && t.pieceMap.slice(0, 16).every((piece) => piece === 1), 90_000);
  const ready = success(await torrent.get()).pieceMap;
  console.log(`READY ${label} | ${ready.filter((piece) => piece === 1).length} of ${ready.length} MiB on disk before the limit drops`);
  success(await client.settings.patch({ downloadLimit: 64 * 1024 }));
  for (const [name, range] of [["range", "Range: bytes=0-\r\n"], ["whole file", ""]] as const) {
    const sockets = await Promise.all(Array.from({ length: 4 }, () => Bun.connect({ hostname: "127.0.0.1", port: Number(new URL(url).port), socket: {
      close() {}, data(socket) { socket.pause(); }, error() {},
      open(socket) { socket.write(`GET ${stream} HTTP/1.1\r\nHost: ${new URL(url).host}\r\n${range}\r\n`); },
    } })));
    await Bun.sleep(1000);
    const started = performance.now();
    const seen: string[] = [];
    while (performance.now() - started < 150_000) {
      const asked = performance.now();
      const answer = await fetch(`${url}${stream}`, { headers: { range: "bytes=0-1023" } }).then(async (response) => { await response.arrayBuffer(); return String(response.status); }, () => "a closed connection");
      if (seen.at(-1) !== answer) { seen.push(answer); console.log(`PLACES ${label} | 4 paused players, ${name} | a fifth request gets ${answer} ${seconds(started)} s after the first try, ${seconds(asked)} s after asking`); }
      if (answer === "206" || seen.length > 5) break;
      await Bun.sleep(500);
    }
    for (const socket of sockets) socket.end();
    await Bun.sleep(1000);
  }
}
{
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.torrents.file.post({ file: new File([new Uint8Array(created.data)], "Film.torrent"), paused: "false" }));
  await Bun.sleep(3000);
  const started = performance.now();
  try {
    const response = await fetch(`${url}${stream}`, { headers: { range: "bytes=0-1023" }, signal: AbortSignal.timeout(130_000) });
    console.log(`NOPEER ${label} | ${response.status} after ${seconds(started)} s | ${(await response.text()).slice(0, 200)}`);
  } catch (error) {
    console.log(`NOPEER ${label} | ${String(error).slice(0, 80)} after ${seconds(started)} s`);
  }
}
await engine.remove(seed.data);
await lease.disposeAsync();
await rm(directory, { force: true, recursive: true });
process.exit(0);
