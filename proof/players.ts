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
for (const together of [true, false]) {
  for (const [name, range] of [["range", "Range: bytes=0-\r\n"], ["whole file", ""]] as const) {
    await using app = await application();
    const { client, url } = await app.start();
    success(await client.settings.patch({ downloadLimit: 8 * MiB }));
    success(await client.torrents.post({ paused: false, source: magnet }));
    const torrent = client.torrents({ id: parsed.infoHash as string });
    // An empty map means that the magnet has no metadata yet.
    await waitFor(async () => success(await torrent.get()), (t) => t.pieceMap.length > 0 && t.pieceMap.slice(0, 40).every((piece) => piece === 1), 90_000);
    success(await client.settings.patch({ downloadLimit: 64 * 1024 }));
    const began = performance.now();
    const players: string[] = [];
    const sockets: { end: () => void }[] = [];
    const join = async (player: number) => {
      const answered = Promise.withResolvers<void>();
      players[player] = "no answer";
      sockets.push(await Bun.connect({ hostname: "127.0.0.1", port: Number(new URL(url).port), socket: {
        close() { players[player] += `, closed ${seconds(began)} s`; answered.resolve(); },
        data(socket, data) { players[player] = `${data.toString("latin1").split("\r\n")[0]?.slice(9)} at ${seconds(began)} s`; socket.pause(); answered.resolve(); },
        error() {},
        open(socket) { socket.write(`GET ${stream} HTTP/1.1\r\nHost: ${new URL(url).host}\r\n${range}\r\n`); },
      } }));
      if (!together) await Promise.race([answered.promise, Bun.sleep(5000)]);
    };
    if (together) await Promise.all([0, 1, 2, 3].map(join));
    else for (const player of [0, 1, 2, 3]) await join(player);
    await Bun.sleep(1000);
    const started = performance.now();
    const seen: string[] = [];
    while (performance.now() - started < 60_000) {
      const answer = await fetch(`${url}${stream}`, { headers: { range: "bytes=0-1023" } }).then(async (response) => { await response.arrayBuffer(); return String(response.status); }, () => "closed");
      if (!seen.at(-1)?.startsWith(answer)) seen.push(`${answer} from ${seconds(started)} s`);
      if (answer === "206") break;
      await Bun.sleep(250);
    }
    console.log(`PLACES ${label} | ${name}, four players ${together ? "together" : "one after another"} | players: ${players.join("; ")} | fifth request: ${seen.join(", ")}`);
    for (const socket of sockets) socket.end();
  }
}
await engine.remove(seed.data);
await lease.disposeAsync();
await rm(directory, { force: true, recursive: true });
process.exit(0);
