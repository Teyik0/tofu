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
const link = process.argv[3];
const pieceBytes = 1024 * 1024;
const MiB = 1024 * 1024;
const size = 480 * 1024 * 1024;
const directory = await mkdtemp(join(tmpdir(), "speed-"));
const path = join(directory, "Film.mkv");
await Bun.write(path, randomBytes(size));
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
  success(await client.settings.patch({ downloadLimit: 4 * MiB }));
  success(await client.torrents.post({ paused: false, source: magnet }));
  const torrent = client.torrents({ id: parsed.infoHash as string });
  await waitFor(async () => success(await torrent.get()), (t) => (t.progress ?? 0) > 0.02, 60_000);
  const phase = async (name: string, player: { every: number; from: number; range: number } | null) => {
    const before = success(await torrent.get());
    const began = performance.now();
    let requests = 0;
    let failures = 0;
    let samples = 0;
    let alone = 0;
    const slowest: number[] = [];
    let running = true;
    const watch = (async () => {
      while (running) {
        samples += 1;
        alone += Number(success(await torrent.get()).peers === 0);
        await Bun.sleep(100);
      }
    })();
    while (performance.now() - began < 24_000) {
      if (!player) {
        await Bun.sleep(250);
        continue;
      }
      const from = player.from + requests * player.range;
      const asked = performance.now();
      const ok = await fetch(`${url}${stream}`, { headers: { range: `bytes=${from}-${from + player.range - 1}` } }).then(async (response) => { await response.arrayBuffer(); return response.status === 206; }, () => false);
      failures += Number(!ok);
      slowest.push(performance.now() - asked);
      requests += 1;
      await Bun.sleep(Math.max(0, began + requests * player.every - performance.now()));
    }
    running = false;
    await watch;
    const after = success(await torrent.get());
    const spent = (performance.now() - began) / 1000;
    const gained = ((after.progress ?? 0) - (before.progress ?? 0)) * size / MiB;
    console.log(`SPEED ${label} | ${link} | ${name} | ${(gained / spent).toFixed(2)} MiB/s finished, ${(((after.downloaded ?? 0) - (before.downloaded ?? 0)) / MiB / spent).toFixed(2)} received | ${requests} requests, ${failures} failed, slowest ${(Math.max(0, ...slowest) / 1000).toFixed(2)} s | no peer in ${alone} of ${samples} samples`);
  };
  await phase("no player", null);
  await phase("player, 4 MiB every 4 s, finished part", { every: 4000, from: 0, range: 4 * MiB });
  await phase("no player again", null);
  await phase("player, 1 MiB every second, part to download", { every: 1000, from: 420 * MiB, range: MiB });
}
await engine.remove(seed.data);
await lease.disposeAsync();
await rm(directory, { force: true, recursive: true });
process.exit(0);
