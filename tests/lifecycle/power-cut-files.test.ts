import { expect, test } from "bun:test";
import { link, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { completedLibrary, smallFile } from "../helpers/completed-library";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { cutPowerAt, loseUnsyncedSaves, syncs } from "../helpers/power-cut";
import { reuseTorrent } from "../helpers/reuse-torrent";

const entry = "tests/helpers/servers/power-cut-server.ts";

test("a tab move cut at its first link leaves the files and can be repeated", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
  );
  await server.stop();
  const next = join(app.directory, "moved");
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
  );
  await cutPowerAt(app.directory, "link");
  await Promise.allSettled([
    server.client.destinations({ id: "default" }).put({
      downloadPath: next,
      moveFiles: true,
      name: "Moved",
    }),
    server.child.exited,
  ]);
  await loseUnsyncedSaves(app.directory, server);
  const old = join(app.downloadPath, source.filename);
  expect(new Uint8Array(await Bun.file(old).bytes())).toEqual(new Uint8Array(source.bytes));
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
    30_000,
  );
  expect(new Uint8Array(await Bun.file(old).bytes())).toEqual(new Uint8Array(source.bytes));
  expect(await readdir(next)).toEqual([]);
  success(
    await server.client.destinations({ id: "default" }).put({
      downloadPath: next,
      moveFiles: true,
      name: "Moved",
    }),
  );
  const target = join(next, source.filename);
  await waitFor(
    async () => (await Bun.file(target).exists()) && !(await Bun.file(old).exists()),
    Boolean,
  );
  expect(new Uint8Array(await Bun.file(target).bytes())).toEqual(new Uint8Array(source.bytes));
}, 90_000);

test("shared data cut at its first link leaves no folder and can be retried", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
  );
  await server.stop();
  const target = await reuseTorrent(app.directory, [{ bytes: source.bytes, path: "renamed.mkv" }]);
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
  );
  const preview = success(
    await server.client.torrents.reuse.preview.post({
      sourceId: source.id,
      torrent: target.torrent,
    }),
  );
  const input = {
    destinationId: "default",
    files: preview.files.map((file) => ({ index: file.index, sourcePath: file.suggested })),
    operationId: crypto.randomUUID(),
    paused: false,
    sourceId: source.id,
    torrent: target.torrent,
  };
  await cutPowerAt(app.directory, "link");
  await Promise.allSettled([server.client.torrents.reuse.post(input), server.child.exited]);
  await loseUnsyncedSaves(app.directory, server);
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
    30_000,
  );
  expect(
    (await readdir(app.downloadPath)).filter((name) => name.startsWith(".tofu-seed-")),
  ).toEqual([]);
  const retried = { ...input, operationId: crypto.randomUUID() };
  expect(success(await server.client.torrents.reuse.post(retried)).id).toBe(target.id);
  await waitFor(
    async () => success(await server.client.torrents({ id: target.id }).get()),
    ({ status }) => status === "seeding",
    30_000,
  );
}, 120_000);

test("pausing 200 torrents in one bulk request syncs the disk at most three times", async () => {
  await using app = await application({ entry });
  const torrents = await completedLibrary(app, Array.from({ length: 200 }, smallFile), {
    verified: true,
  });
  const server = await app.start();
  const ids = torrents.map(({ id }) => id);
  await waitFor(
    async () => success(await server.client.state.get({ query: { detail: "false" } })).torrents,
    (library) => ids.every((id) => library.some((torrent) => torrent.id === id)),
    60_000,
  );
  success(await server.client.settings.patch({ downloadLimit: 1024 }));
  const before = syncs(app.directory);
  success(await server.client.bulk.post({ action: "pause", ids }));
  expect(syncs(app.directory) - before).toBeLessThanOrEqual(3);
}, 120_000);

test("downloading 1,000 small files syncs the disk about once a second", async () => {
  const files = Object.fromEntries(
    Array.from({ length: 1000 }, (_, index) => [
      `file-${index}.bin`,
      Buffer.alloc(512, index % 251),
    ]),
  );
  await using source = await peer(undefined, "Pack", { files });
  await using app = await application({ entry });
  const { client, stop } = await app.start();
  success(await client.settings.patch({ downloadLimit: 32 * 1024 }));
  const started = Date.now();
  const before = syncs(app.directory);
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
    60_000,
  );
  await stop();
  const elapsed = Date.now() - started;
  const rise = syncs(app.directory) - before;
  expect(rise).toBeLessThanOrEqual(Math.floor(elapsed / 1000) + 1 + 3);
}, 120_000);

test("files separated before a repair leave no private folder when the second copy is cut", async () => {
  const files = {
    "Episode 1.mkv": Buffer.alloc(100_000, 1),
    "Episode 2.mkv": Buffer.alloc(100_000, 2),
    "Episode 3.mkv": Buffer.alloc(100_000, 3),
  };
  await using source = await peer(undefined, "Season", { files });
  await using app = await application({ entry });
  let server = await app.start();
  const detail = async () => success(await server.client.torrents({ id: source.id }).get());
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(detail, ({ status }) => status === "seeding");
  await server.stop();
  const folder = join(app.downloadPath, "Season");
  await Promise.all(
    Object.keys(files).map((name) => link(join(folder, name), join(app.directory, name))),
  );
  await rm(join(folder, "Episode 3.mkv"));
  server = await app.start();
  await waitFor(detail, ({ storageIssue }) => storageIssue?.kind === "missing-files", 30_000);
  await cutPowerAt(app.directory, "chmod", 2);
  await Promise.allSettled([
    server.client.torrents({ id: source.id }).repair.post(),
    server.child.exited,
  ]);
  const privateFolders = async () =>
    (await readdir(app.downloadPath)).filter((name) => name.startsWith(".tofu-private-"));
  expect(await privateFolders()).toHaveLength(1);
  await loseUnsyncedSaves(app.directory, server);

  server = await app.start();
  await waitFor(privateFolders, (folders) => folders.length === 0, 20_000);
  expect(await readdir(folder)).toEqual(expect.arrayContaining(["Episode 1.mkv", "Episode 2.mkv"]));
}, 120_000);
