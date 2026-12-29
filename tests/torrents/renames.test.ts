import { expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";
import parseTorrent from "parse-torrent";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { interruptedRename } from "../helpers/rename-recovery";

test("renaming refuses same-size replaced data until its pieces are verified", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await client.torrents({ id: source.id }).pause.post());
  const path = join(app.downloadPath, source.filename);
  const changed = Buffer.alloc(source.bytes.length, 0x43);
  await rm(path);
  await Bun.write(path, changed);
  const renamed = await client.torrents({ id: source.id }).rename.post({
    name: "Unverified.mkv",
    path: source.filename,
  });
  expect(renamed.status).toBe(409);
  expect(await Bun.file(join(app.downloadPath, "Unverified.mkv")).exists()).toBe(false);
  expect(Array.from(await Bun.file(path).bytes())).toEqual(Array.from(changed));
  const detail = success(await client.torrents({ id: source.id }).get());
  expect(detail.storageIssue?.kind).toBe("modified-files");
  expect(detail.files[0]?.name).toBe(source.filename);
  expect(
    (await client.torrents({ id: source.id }).files({ index: "0" }).content.get()).status,
  ).toBe(409);
});

test("renamed partial downloads retain their hash, state, bytes and mapping across restart, verification and repair", async () => {
  await using source = await peer(512 * 1024, "Original.mkv");
  await using reserved = await peer(undefined, "Reserved.mkv");
  await using app = await application();
  let server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 128 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) > 0 && (torrent.progress ?? 1) < 1,
  );
  success(await server.client.torrents({ id: source.id }).pause.post());
  const originalHost = success(await server.client.torrents({ id: source.id }).host.get());
  success(
    await server.client
      .torrents({ id: source.id })
      .rename.post({ name: "Renamed.mkv", path: source.filename }),
  );
  expect(success(await server.client.torrents({ id: source.id }).get()).status).toBe("paused");
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(false);
  expect(success(await server.client.torrents({ id: source.id }).host.get()).magnet).toBe(
    originalHost.magnet,
  );
  const partsFiles = async () =>
    (await readdir(app.downloadPath)).filter((name) => name.endsWith(".parts"));
  const renamedParts = await partsFiles();
  expect(renamedParts).toHaveLength(1);
  await server.stop();
  server = await app.start();
  expect(success(await server.client.torrents({ id: source.id }).get()).files[0]?.name).toBe(
    "Renamed.mkv",
  );
  success(await server.client.torrents({ id: source.id }).verify.post());
  expect(success(await server.client.torrents({ id: source.id }).get()).status).toBe("paused");
  expect(await partsFiles()).toEqual(renamedParts);
  success(await server.client.torrents({ id: source.id }).resume.post());
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expect(new Uint8Array(await readFile(join(app.downloadPath, "Renamed.mkv")))).toEqual(
    new Uint8Array(source.bytes),
  );
  success(await server.client.torrents({ id: source.id }).repair.post());
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const renamedContent = await server.client
    .torrents({ id: source.id })
    .files({ index: "0" })
    .content.get();
  expectBytes(renamedContent, source.bytes);
  expect(renamedContent.response.headers.get("content-disposition")).toContain("Renamed.mkv");
  const streaming = treaty<Api>(server.url, {
    async onResponse(response) {
      return await response.arrayBuffer();
    },
  }).api;
  const streamed = await streaming
    .torrents({ id: source.id })
    .files({ index: "0" })
    .stream({ name: "Renamed.mkv" })
    .get({ headers: { range: "bytes=0-1023" } });
  expect(streamed.error).toBeNull();
  expect(streamed.status).toBe(206);
  const range = streamed.data;
  if (!(range instanceof ArrayBuffer)) {
    throw new Error("Expected a binary media range");
  }
  expect(Array.from(new Uint8Array(range))).toEqual(Array.from(source.bytes.subarray(0, 1024)));
  success(
    await server.client.settings.patch({
      queue: { enabled: true, maxActive: 0, maxDownloads: 0, maxSeeds: 0 },
    }),
  );
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "queued",
  );
  success(
    await server.client
      .torrents({ id: source.id })
      .rename.post({ name: "Queued.mkv", path: "Renamed.mkv" }),
  );
  expect(success(await server.client.torrents({ id: source.id }).get()).status).toBe("queued");
  success(await server.client.torrents({ id: source.id }).options.patch({ forceStart: true }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(
    await server.client
      .torrents({ id: source.id })
      .rename.post({ name: "Forced.mkv", path: "Queued.mkv" }),
  );
  const forced = success(await server.client.torrents({ id: source.id }).get());
  expect(forced.forceStart).toBe(true);
  expect(forced.status).not.toBe("paused");
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  success(
    await server.client.settings.patch({
      queue: { enabled: false, maxActive: 0, maxDownloads: 0, maxSeeds: 0 },
    }),
  );
  success(await server.client.torrents.post({ paused: false, source: reserved.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: reserved.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await server.client.torrents({ id: reserved.id }).pause.post());
  await rm(join(app.downloadPath, reserved.filename));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const collision = await server.client
    .torrents({ id: source.id })
    .rename.post({ name: reserved.filename, path: "Forced.mkv" });
  expect(collision.status).toBe(409);
  expect(collision.error?.value).toMatchObject({
    detail: expect.stringContaining("already used by another torrent"),
  });
  const unchanged = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expect(unchanged.files[0]?.name).toBe("Forced.mkv");
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
});

test("folder renames update all torrent paths atomically while preserving unrelated files and rejecting unsafe targets", async () => {
  await using app = await application();
  const { client } = await app.start();
  const folder = join(app.downloadPath, "Original folder");
  await mkdir(join(folder, "nested"), { recursive: true });
  await Bun.write(join(folder, "first.txt"), "First file");
  await Bun.write(join(folder, "nested", "second.txt"), "Second file");
  const created = success(
    await client["torrent-creation"].post({
      comment: "",
      path: folder,
      pieceSize: "auto",
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const parsed = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
  await waitFor(
    async () => success(await client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  await Bun.write(join(folder, "unrelated.txt"), "Keep this file");
  await mkdir(join(app.downloadPath, "Existing"));
  expect(
    (
      await client
        .torrents({ id: parsed.infoHash })
        .rename.post({ name: "Existing", path: "Original folder" })
    ).status,
  ).toBe(409);
  expect(
    (
      await client
        .torrents({ id: parsed.infoHash })
        .rename.post({ name: "Escaped", path: "../outside" })
    ).status,
  ).toBe(422);
  expect(
    (
      await client
        .torrents({ id: parsed.infoHash })
        .rename.post({ name: "../Escaped", path: "Original folder" })
    ).status,
  ).toBe(422);
  expect(
    (
      await client
        .torrents({ id: parsed.infoHash })
        .rename.post({ name: "CON", path: "Original folder" })
    ).status,
  ).toBe(422);
  const outside = join(app.directory, "outside");
  await mkdir(outside);
  await symlink(outside, join(app.downloadPath, "Escape"), "dir");
  expect(
    (
      await client
        .torrents({ id: parsed.infoHash })
        .rename.post({ name: "Escape", path: "Original folder" })
    ).status,
  ).toBe(409);
  success(
    await client
      .torrents({ id: parsed.infoHash })
      .rename.post({ name: "New folder", path: "Original folder" }),
  );
  const host = success(await client.torrents({ id: parsed.infoHash }).host.get());
  expect(host.files.map((file) => file.path)).toEqual([
    "New folder/first.txt",
    "New folder/nested/second.txt",
  ]);
  expect(success(await client.torrents({ id: parsed.infoHash }).get()).name).toBe("New folder");
  expect(success(await client.state.get()).torrents[0]?.name).toBe("New folder");
  expect(await Bun.file(join(folder, "unrelated.txt")).text()).toBe("Keep this file");
  expect(await Bun.file(join(app.downloadPath, "New folder", "first.txt")).text()).toBe(
    "First file",
  );
  expect(await Bun.file(join(app.downloadPath, "New folder", "nested", "second.txt")).text()).toBe(
    "Second file",
  );
  expect(await Bun.file(join(folder, "first.txt")).exists()).toBe(false);
  await waitFor(
    async () => success(await client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(
    await client
      .torrents({ id: parsed.infoHash })
      .rename.post({ name: "Renamed nested", path: "New folder/nested" }),
  );
  expect(
    await Bun.file(join(app.downloadPath, "New folder", "Renamed nested", "second.txt")).text(),
  ).toBe("Second file");
  await waitFor(
    async () => success(await client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await client.torrents({ id: parsed.infoHash }).verify.post());
  expect(success(await client.torrents({ id: parsed.infoHash }).get()).storageIssue).toBeNull();
});

test("startup rolls back unpublished rename paths and completes committed rename cleanup without losing data", async () => {
  await using source = await peer(undefined, "Journal.mkv");
  await using app = await application();
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await server.client.torrents({ id: source.id }).pause.post());
  await server.stop();
  const rolledBack = await interruptedRename(app.directory, source.id, "Uncommitted.mkv", false);
  const settled = async () =>
    await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      ({ status }) => status === "paused",
    );
  server = await app.start();
  await settled();
  expect(await Bun.file(rolledBack.target).exists()).toBe(false);
  expect(new Uint8Array(await readFile(rolledBack.source))).toEqual(new Uint8Array(source.bytes));
  expect(success(await server.client.torrents({ id: source.id }).get()).files[0]?.name).toBe(
    source.filename,
  );
  await server.stop();
  const committed = await interruptedRename(app.directory, source.id, "Committed.mkv", true);
  server = await app.start();
  await settled();
  expect(await Bun.file(committed.source).exists()).toBe(false);
  expect(success(await server.client.torrents({ id: source.id }).get()).files[0]?.name).toBe(
    "Committed.mkv",
  );
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
});

test("a queue pass during the restart after a rename leaves the torrent running", async () => {
  await using app = await application();
  const { client } = await app.start();
  const folder = join(app.downloadPath, "Season");
  await mkdir(folder);
  await Promise.all(
    Array.from({ length: 100 }, (_, index) =>
      Bun.write(
        join(folder, `Episode ${index} with a long name that widens the metadata.txt`),
        `${index}`,
      ),
    ),
  );
  const created = success(
    await client["torrent-creation"].post({
      comment: "",
      path: folder,
      pieceSize: "auto",
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const { infoHash } = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
  const torrent = client.torrents({ id: infoHash });
  await waitFor(
    async () => success(await torrent.get()),
    (detail) => detail.status === "seeding",
  );
  const renaming = new AbortController();
  let passes = 0;
  const reconcile = async () => {
    while (!renaming.signal.aborted) {
      // biome-ignore lint/performance/noAwaitInLoops: Each queue pass follows the previous one.
      await torrent.queue.post({ position: "top" });
      passes += 1;
    }
  };
  const reconciling = [reconcile(), reconcile(), reconcile(), reconcile()];
  const renamed = await torrent.rename.post({ name: "Renamed season", path: "Season" });
  renaming.abort();
  await Promise.all(reconciling);
  success(renamed);
  expect(passes).toBeGreaterThan(reconciling.length);
  const { error, status } = await waitFor(
    async () => success(await torrent.get()),
    (detail) => detail.error !== null || detail.status === "seeding",
  );
  expect({ error, status }).toEqual({ error: null, status: "seeding" });
});
