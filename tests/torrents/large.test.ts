import { test } from "bun:test";
import { lstatSync, truncateSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import parseTorrent from "parse-torrent";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";

test("large file", async () => {
  const size = Number(process.env.LARGE ?? 3) * 1024 ** 3;
  await using seed = await application();
  const { client: source } = await seed.start();
  const folder = join(seed.downloadPath, "Season");
  await mkdir(folder, { recursive: true });
  await Bun.write(join(folder, "Episode 1.mkv"), "a");
  truncateSync(join(folder, "Episode 1.mkv"), size);
  await Bun.write(join(folder, "Episode 2.mkv"), Buffer.alloc(3_000_000, 5));
  const { torrent } = success(await source["torrent-creation"].post({ comment: "", path: folder, pieceSize: "4194304", private: false, startSeeding: true, trackers: [] } as never));
  const { infoHash: id } = await parseTorrent(new Uint8Array(await torrent.arrayBuffer()));
  const { port } = success(await source.host.get()).session;
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.file.post({ file: torrent, paused: "true" }));
  success(await client.torrents({ id }).files({ index: "1" }).put({ priority: "skip" }));
  success(await client.torrents({ id }).resume.post());
  success(await source.torrents({ id }).resume.post());
  success(await client.torrents({ id }).peers.post({ peer: `127.0.0.1:${port}` }));
  const began = Date.now();
  const path = join(app.downloadPath, "Season", "Episode 1.mkv");
  const parts = join(app.downloadPath, "Season", `.zigtorrent-${id}.parts`);
  const show = async (step: string) => {
    const t = success(await client.torrents({ id }).get());
    const p = lstatSync(parts, { throwIfNoEntry: false });
    console.log(`PROBE ${((Date.now() - began) / 1000).toFixed(1)}s ${step} | ${t.status} ${t.progress} ${t.files[0]?.priority}:${t.files[0]?.downloaded} | ${t.storageIssue?.kind ?? "no issue"} | file date +${((lstatSync(path).mtimeMs - began) / 1000).toFixed(1)} parts ${p?.size ?? 0} (${(p?.blocks ?? 0) * 512})`);
    return t;
  };
  await waitFor(async () => success(await client.torrents({ id }).get()), ({ status }) => status === "seeding", 400_000);
  await show("done");
  for (const [priority, seconds] of [["skip", 1], ["normal", 45], ["skip", 40], ["normal", 45]] as const) {
    success(await client.torrents({ id }).files({ index: "0" }).put({ priority }));
    for (let i = 0; i < seconds; i += 3) {
      await show(priority);
      await Bun.sleep(Math.min(3, seconds) * 1000);
    }
  }
  const last = await show("end");
  if (last.storageIssue) throw new Error("storage issue");
}, 900_000);
