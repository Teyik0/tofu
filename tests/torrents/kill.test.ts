import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { reuseTorrent } from "../helpers/reuse-torrent";

test.skipIf(process.platform !== "linux")(
  "the app opens after a shared copy to another drive was refused",
  async () => {
    const folder = await mkdtemp("/dev/shm/tofu-");
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => rm(folder, { force: true, recursive: true }));
    await using app = await application();
    let server = await app.start();
    await mkdir(folder, { recursive: true });
    const bytes = Buffer.alloc(65_536, 0x61);
    await Bun.write(join(folder, "actual.bin"), bytes);
    const target = await reuseTorrent(app.directory, [{ bytes, path: "target.bin" }]);
    const refused = await server.client.torrents.reuse.post({
      destinationId: "default",
      files: [{ index: 0, sourcePath: "actual.bin" }],
      operationId: crypto.randomUUID(),
      paused: false,
      sourceDirectory: folder,
      torrent: target.torrent,
    });
    console.log("REUSE", refused.status, JSON.stringify(refused.error));
    expect(refused.status).toBe(409);
    await server.stop();
    server = await app.start();
    expect(success(await server.client.state.get()).torrents).toHaveLength(0);
  },
  90_000,
);

test("a killed app keeps its downloaded data and finishes the download", async () => {
  await using source = await peer(64 * 1024 * 1024, "Partial.mkv");
  await using seed = await peer(4 * 1024 * 1024, "Seed.mkv");
  await using app = await application();
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: seed.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: seed.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await server.client.settings.patch({ downloadLimit: 2 * 1024 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  const read = async (id: string) => success(await server.client.torrents({ id }).get());
  for (const share of [0.15, 0.4, 0.65]) {
    const before = await waitFor(
      () => read(source.id),
      (torrent) => (torrent.progress ?? 0) > share,
      60_000,
    );
    await server.kill();
    server = await app.start();
    const first = await read(source.id);
    const seen = new Set<string>();
    const after = await waitFor(
      () => read(source.id),
      (torrent) => {
        seen.add(torrent.status);
        return Boolean(torrent.storageIssue) || ["downloading", "idle"].includes(torrent.status);
      },
      30_000,
    );
    const seeding = await waitFor(
      () => read(seed.id),
      (torrent) => Boolean(torrent.storageIssue) || torrent.status === "seeding",
      30_000,
    );
    console.log(
      "KILL",
      JSON.stringify({
        after: after.downloaded,
        before: before.downloaded,
        firstAfter: first.downloaded,
        issue: after.storageIssue,
        receivedAfter: after.received,
        receivedBefore: before.received,
        seedIssue: seeding.storageIssue,
        seen: [...seen],
      }),
    );
    expect(after.storageIssue).toBeNull();
    expect(seeding.storageIssue).toBeNull();
    expect(after.downloaded ?? 0).toBeGreaterThanOrEqual(before.downloaded ?? 0);
  }
  success(await server.client.settings.patch({ downloadLimit: 0 }));
  await waitFor(
    () => read(source.id),
    (torrent) => torrent.status === "seeding",
    60_000,
  );
  expect(
    Buffer.from(source.bytes).equals(await readFile(join(app.directory, "downloads", source.filename))),
  ).toBe(true);
}, 240_000);
