import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { application } from "../tests/helpers/app";
import { success } from "../tests/helpers/assert";
import { peer } from "../tests/helpers/peer";
import { waitFor } from "../tests/helpers/poll";

const [, , mode, minutes, label] = process.argv;
const end = Date.now() + Number(minutes) * 60_000;
const counts: Record<string, number> = {};
const count = (key: string) => { counts[key] = (counts[key] ?? 0) + 1; };
const gaps: number[] = [];
const downloads: number[] = [];
let round = 0;

while (Date.now() < end) {
  await using app = await application({ entry: "tests/helpers/servers/deferred-flush-server.ts" });
  const directory = join(app.directory, "state", "flushes");
  await mkdir(directory, { recursive: true });
  const server = await app.start();
  for (let item = 0; item < 4 && Date.now() < end; item += 1) {
    round += 1;
    await Promise.all((await readdir(directory)).map((name) => rm(join(directory, name))));
    await using source = await peer(4 * 1024 * 1024, `Example - ${item}.mkv`);
    const torrent = server.client.torrents({ id: source.id });
    const url = `${server.url}/api/torrents/${source.id}/files/0/stream/${encodeURIComponent(source.filename)}`;
    success(await server.client.settings.patch({ downloadLimit: 256 * 1024 }));
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    const before = await waitFor(async () => success(await torrent.get()), (value) => value.pieceMap[0] === 1 && (value.progress ?? 1) < 1);
    const lifted = performance.now();
    success(await server.client.settings.patch({ downloadLimit: 0 }));
    if (mode === "late") await waitFor(async () => success(await torrent.get()), (value) => value.status === "seeding");
    gaps.push(performance.now() - lifted);
    let outcome: string | null = null;
    const answered = (async () => {
      const response = await fetch(url, { headers: { range: "bytes=0-1023" } });
      const body = Buffer.from(await response.arrayBuffer());
      outcome = response.status === 206 ? (body.equals(Buffer.from(source.bytes.subarray(0, 1024))) ? "206 right bytes" : "206 WRONG BYTES") : `${response.status} ${body.toString().slice(0, 300)}`;
    })();
    let files: string[] = [];
    const limit = Date.now() + 20_000;
    while (outcome === null && !files.some((name) => name.endsWith(".pending")) && Date.now() < limit) {
      await Bun.sleep(5);
      files = await readdir(directory);
    }
    files = await readdir(directory);
    const fenced = files.some((name) => name.endsWith(".pending"));
    const now = success(await torrent.get());
    if (fenced) {
      count("fence requested, as the test expects");
      if (mode === "exact") {
        await waitFor(async () => success(await torrent.get()), (value) => value.progress === 1 && value.pieceMap.every((piece) => piece === 1));
        downloads.push(performance.now() - lifted);
      }
      for (const name of files.filter((file) => file.endsWith(".pending"))) await Bun.write(join(directory, name.replace(".pending", ".release")), "");
      await answered;
      count(`  then ${outcome}`);
    } else {
      count(`NO FENCE: ${outcome ?? "NO ANSWER in 20 s"}`);
      if (mode === "exact") console.log(`RACE ${label} round ${round} | progress when the limit was lifted ${before.progress} | request sent ${gaps.at(-1)?.toFixed(0)} ms after | first request: ${outcome ?? "NO ANSWER"} | now ${now.status} ${now.progress} ${now.error} | issue ${JSON.stringify(success(await torrent.host.get()).storageIssue)} | refused reservations ${files.filter((name) => name.endsWith(".unreserved")).join()}`);
    }
    success(await torrent.delete({ deleteFiles: true }));
  }
}
const spread = (values: number[]) => { const sorted = values.toSorted((a, b) => a - b); return sorted.length ? [0, 0.01, 0.05, 0.5, 0.95, 0.99, 1].map((part) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))]?.toFixed(0)).join("/") : "-"; };
console.log(`RESULT ${label} ${mode} rounds=${round} ${JSON.stringify(counts)} | ms from lifting the limit, min/p1/p5/p50/p95/p99/max: request sent ${spread(gaps)}, download seen complete ${spread(downloads)}`);
process.exit(0);
