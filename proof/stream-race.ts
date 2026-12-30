import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { application } from "../tests/helpers/app";
import { success } from "../tests/helpers/assert";
import { peer } from "../tests/helpers/peer";
import { waitFor } from "../tests/helpers/poll";

const [, , mode, minutes, label] = process.argv;
const end = Date.now() + Number(minutes) * 60_000;
const counts: Record<string, number> = {};
const count = (key: string) => { counts[key] = (counts[key] ?? 0) + 1; };
const range = { range: "bytes=0-1023" };
let round = 0;

async function describe(response: Response, bytes: Uint8Array) {
  const body = new Uint8Array(await response.arrayBuffer());
  if (response.status === 206) return Buffer.from(body).equals(Buffer.from(bytes.subarray(0, 1024))) ? "206 right bytes" : "206 WRONG BYTES";
  return `${response.status} ${Buffer.from(body).toString().slice(0, 300)}`;
}

while (Date.now() < end) {
  await using app = await application(mode === "exact" ? { entry: "tests/helpers/servers/deferred-flush-server.ts" } : undefined);
  const directory = join(app.directory, "state", "flushes");
  await mkdir(directory, { recursive: true });
  const server = await app.start();
  const pending = async () => (await readdir(directory)).filter((name) => name.endsWith(".pending"));
  for (let item = 0; item < 4 && Date.now() < end; item += 1) {
    round += 1;
    await using source = await peer(4 * 1024 * 1024, `Example - ${item}.mkv`);
    const torrent = server.client.torrents({ id: source.id });
    const url = `${server.url}/api/torrents/${source.id}/files/0/stream/${encodeURIComponent(source.filename)}`;
    const state = async () => {
      const [detail, host] = [success(await torrent.get()), success(await torrent.host.get())];
      return JSON.stringify({ error: detail.error, issue: host.storageIssue, progress: detail.progress, status: detail.status });
    };
    success(await server.client.settings.patch({ downloadLimit: 256 * 1024 }));
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    await waitFor(async () => success(await torrent.get()), (value) => value.pieceMap[0] === 1 && (value.progress ?? 1) < 1);
    const known = new Set(await pending());
    const lifted = performance.now();
    success(await server.client.settings.patch({ downloadLimit: 0 }));
    const patched = performance.now() - lifted;
    if (mode === "exact") {
      const at = await state();
      const first = fetch(url, { headers: range });
      const answered = first.then((response) => describe(response, source.bytes));
      let outcome: string | null = null;
      void answered.then((value) => { outcome = value; });
      let ticket: string | undefined;
      const limit = Date.now() + 20_000;
      while (!(outcome || ticket) && Date.now() < limit) {
        ticket = (await pending()).find((name) => !known.has(name));
        if (!ticket) await Bun.sleep(10);
      }
      if (ticket) {
        count("fence requested, as the test expects");
        for (const name of await pending()) await Bun.write(join(directory, name.replace(".pending", ".release")), "");
        const value = await answered;
        count(`  then ${value.slice(0, 120)}`);
      } else {
        const value = outcome ?? "NO ANSWER in 20 s";
        count(`NO FENCE, first request: ${value.slice(0, 160)}`);
        console.log(`RACE ${label} round ${round} | patch took ${patched.toFixed(0)} ms | just before: ${at} | first request: ${value} | now: ${await state()}`);
      }
    } else {
      let seedingSince = 0;
      const until = Date.now() + 30_000;
      let previous = "";
      while (Date.now() < until && !(seedingSince && Date.now() - seedingSince > 1500)) {
        const value = await describe(await fetch(url, { headers: range }), source.bytes);
        count(value.slice(0, 160));
        if (value !== previous && !value.startsWith("206 right")) console.log(`REFUSED ${label} round ${round} | ${(performance.now() - lifted).toFixed(0)} ms after the limit | ${value} | ${await state()}`);
        previous = value;
        if (!seedingSince && success(await torrent.get()).status === "seeding") seedingSince = Date.now();
      }
      if (!seedingSince) { count("never reached seeding"); console.log(`STUCK ${label} round ${round} ${await state()}`); }
      const last = JSON.parse(await state());
      count(last.issue ? `storage issue at the end: ${last.issue.kind}` : "no storage issue at the end");
    }
    success(await torrent.delete({ deleteFiles: true }));
  }
}
console.log(`RESULT ${label} ${mode} rounds=${round} ${JSON.stringify(counts, null, 1)}`);
process.exit(0);
