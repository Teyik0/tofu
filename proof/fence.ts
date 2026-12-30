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
  await waitFor(async () => success(await torrent.get()), (t) => t.pieceMap.length > 0 && t.pieceMap.slice(0, 16).every((piece) => piece === 1), 90_000);
  for (const rate of [2048, 256, 64]) {
    success(await client.settings.patch({ downloadLimit: rate * 1024 }));
    await Bun.sleep(4000);
    const waits: string[] = [];
    let fewest = Number.POSITIVE_INFINITY;
    let asking = true;
    const watch = (async () => {
      while (asking) {
        fewest = Math.min(fewest, success(await torrent.get()).peers);
        await Bun.sleep(50);
      }
    })();
    for (let turn = 0; turn < 5; turn += 1) {
      const asked = performance.now();
      const answer = await fetch(`${url}${stream}`, { headers: { range: "bytes=0-1023" } }).then(async (response) => { await response.arrayBuffer(); return String(response.status); }, () => "closed");
      waits.push(`${answer} ${((performance.now() - asked) / 1000).toFixed(2)}`);
      await Bun.sleep(1500);
    }
    asking = false;
    await watch;
    const { progress } = success(await torrent.get());
    console.log(`FENCE ${label} | pieces of ${pieceBytes / 1024} KiB | source ${rate} KiB/s | the same finished KiB, five times: ${waits.join(", ")} s | fewest peers meanwhile ${fewest} | progress ${(progress ?? 0).toFixed(2)}`);
  }
}
await engine.remove(seed.data);
await lease.disposeAsync();
await rm(directory, { force: true, recursive: true });
process.exit(0);
