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
const pieceBytes = Number(process.argv[3]) * 1024;
const MiB = 1024 * 1024;
const directory = await mkdtemp(join(tmpdir(), "fence-"));
const path = join(directory, "Film.mkv");
await Bun.write(path, randomBytes(160 * MiB));
const { engine, lease } = await fixtureEngine();
const created = await engine.create_torrent({ created_by: "measure", path, piece_length_bytes: pieceBytes });
if (created.error) throw created.error;
const seed = await engine.start_seed({ listen_address: "127.0.0.1:0", source_path: path, torrent: created.data });
if (seed.error) throw seed.error;
const bound = await waitFor(async () => { const r = await engine.snapshot(seed.data); if (r.error) throw r.error; return r.data; }, (s) => s.listening && s.phase === "seeding");
const parsed = await parseTorrent(created.data);
const magnet = `${toMagnetURI(parsed)}&x.pe=127.0.0.1:${bound.bound_address?.split(":").pop()}`;
const stream = `/api/torrents/${parsed.infoHash}/files/0/stream/Film.mkv`;
{
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: 8 * MiB }));
  success(await client.torrents.post({ paused: false, source: magnet }));
  const torrent = client.torrents({ id: parsed.infoHash as string });
  await waitFor(async () => success(await torrent.get()), (t) => t.pieceMap.slice(0, 16).every((piece) => piece === 1), 90_000);
  const ask = async () => {
    const asked = performance.now();
    const answer = await fetch(`${url}${stream}`, { headers: { range: "bytes=0-1023" } }).then(async (response) => { await response.arrayBuffer(); return String(response.status); }, () => "closed");
    return `${answer} ${((performance.now() - asked) / 1000).toFixed(2)}`;
  };
  const variant = process.argv[4];
  const pausePlayers = () => Promise.all(Array.from({ length: 4 }, () => Bun.connect({ hostname: "127.0.0.1", port: Number(new URL(url).port), socket: {
    close() {}, data(socket) { socket.pause(); }, error() {},
    open(socket) { socket.write(`GET ${stream} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nRange: bytes=0-\r\n\r\n`); },
  } })));
  const slow = async () => void success(await client.settings.patch({ downloadLimit: Number(process.argv[5] ?? 64) * 1024 }));
  if (variant === "limit lowered, no other player") {
    await slow();
  } else if (variant === "limit lowered 25 s before four paused players") {
    await slow();
    await Bun.sleep(25_000);
    await pausePlayers();
  } else if (variant === "four paused players, limit unchanged") {
    await pausePlayers();
  } else {
    await slow();
    await pausePlayers();
  }
  await Bun.sleep(1000);
  const answers: string[] = [];
  for (let turn = 0; turn < 4; turn += 1) answers.push(await ask());
  console.log(`STALL ${label} | ${variant} | a finished KiB, four times in a row: ${answers.join(", ")} s`);
}
await engine.remove(seed.data);
await lease.disposeAsync();
await rm(directory, { force: true, recursive: true });
process.exit(0);
