import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { storedTorrent } from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

const length = 4 * 1024 * 1024;

async function detailOf(client: Client, id: string) {
  return success(await client.torrents({ id }).get());
}

async function partly(client: Client, magnet: string, id: string) {
  success(await client.settings.patch({ downloadLimit: 1024 * 1024 }));
  success(await client.torrents.post({ paused: false, source: magnet }));
  await waitFor(
    async () => await detailOf(client, id),
    ({ downloaded }) => (downloaded ?? 0) > length / 4,
  );
}

async function blocked(client: Client, id: string) {
  await waitFor(
    async () => await detailOf(client, id),
    ({ storageIssue }) => storageIssue !== null,
  );
}

async function completes(client: Client, id: string) {
  success(await client.settings.patch({ downloadLimit: 0 }));
  const completed = await waitFor(
    async () => await detailOf(client, id),
    ({ status, storageIssue }) => status === "seeding" || storageIssue !== null,
    30_000,
  );
  expect(completed).toMatchObject({ error: null, status: "seeding", storageIssue: null });
}

test.each([{ damaged: false }, { damaged: true }])(
  "an unfinished torrent whose file was away continues after Verify (damaged: $damaged)",
  async ({ damaged }) => {
    await using source = await peer(length, "Unfinished.mkv");
    await using app = await application();
    let server = await app.start();
    success(await server.client.settings.patch({ downloadLimit: 128 * 1024 }));
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    await waitFor(
      () => (JSON.parse(storedTorrent(app.directory, source.id).value) as StoredEntry).storageFiles,
      (files) => (files?.length ?? 0) > 0,
      30_000,
    );
    await server.stop();
    const path = join(app.downloadPath, source.filename);
    await rename(path, `${path}.away`);
    server = await app.start();
    await blocked(server.client, source.id);
    await rename(`${path}.away`, path);
    if (damaged) {
      const { size } = await stat(path);
      await writeFile(path, Buffer.alloc(size, 7), { flag: "r+" });
    }
    success(await server.client.torrents({ id: source.id }).verify.post());
    if (damaged) {
      success(await server.client.torrents({ id: source.id }).verify.post());
      expect(await detailOf(server.client, source.id)).toMatchObject({
        status: "error",
        storageIssue: { kind: "missing-files" },
      });
      return;
    }
    await completes(server.client, source.id);
  },
  90_000,
);

test("an unfinished torrent continues after Locate finds all its data, and not without it", async () => {
  await using source = await peer(length, "Unfinished.mkv");
  await using app = await application();
  let server = await app.start();
  await partly(server.client, source.magnet, source.id);
  await server.stop();
  const found = join(app.directory, "found");
  await rename(app.downloadPath, found);
  server = await app.start();
  await blocked(server.client, source.id);
  const torrent = server.client.torrents({ id: source.id });
  const empty = join(app.directory, "empty");
  await mkdir(empty);
  success(await torrent.locate.post({ downloadPath: empty }));
  expect(await detailOf(server.client, source.id)).toMatchObject({
    storageIssue: { kind: "modified-files" },
  });
  success(await torrent.locate.post({ downloadPath: found }));
  await completes(server.client, source.id);
}, 60_000);

test("Verify during a download with large pieces lets it continue", async () => {
  await using seed = await application();
  const source = await seededSeason(
    seed,
    { "Episode 1.mkv": randomBytes(6 * 1024 * 1024), "Episode 2.mkv": randomBytes(length) },
    "1048576",
  );
  await using app = await application();
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 2 * 1024 * 1024 }));
  success(await client.torrents.file.post({ file: source.file, paused: "false" }));
  await source.connect(client);
  for (const pieces of [1, 3]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each check interrupts the download that follows the previous one.
    await waitFor(
      async () => await detailOf(client, source.id),
      ({ downloaded }) => (downloaded ?? 0) >= pieces * 1024 * 1024,
      30_000,
    );
    success(await client.torrents({ id: source.id }).verify.post());
    expect(await detailOf(client, source.id)).toMatchObject({ error: null, storageIssue: null });
    await source.connect(client);
  }
  await completes(client, source.id);
}, 90_000);

test("Locate never continues in an edited file of which nothing was known", async () => {
  await using source = await peer(length, "Edited.mkv");
  await using app = await application();
  const { client } = await app.start();
  const file = new File([new Uint8Array(source.torrentFile)], "source.torrent");
  success(await client.torrents.file.post({ file, paused: "true" }));
  const edited = Buffer.from(source.bytes);
  edited.fill(7, 0, 100_000);
  const folder = join(app.directory, "edited");
  await Bun.write(join(folder, source.filename), edited);
  success(await client.torrents({ id: source.id }).locate.post({ downloadPath: folder }));
  success(await client.torrents({ id: source.id }).verify.post());
  expect(await detailOf(client, source.id)).toMatchObject({
    storageIssue: { kind: "modified-files" },
  });
  expect((await client.torrents({ id: source.id }).resume.post()).status).toBe(409);
  expect(edited.equals(await Bun.file(join(folder, source.filename)).bytes())).toBe(true);
});
