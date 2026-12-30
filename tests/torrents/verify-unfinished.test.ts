import { expect, test } from "bun:test";
import { mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored } from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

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
  "an unfinished torrent continues after Verify unless its data is damaged ($damaged)",
  async ({ damaged }) => {
    await using source = await peer(length, "Unfinished.mkv");
    await using app = await application();
    let server = await app.start();
    await partly(server.client, source.magnet, source.id);
    await server.stop();
    changeStored(app.directory, source.id, (entry) => {
      for (const file of entry.storageFiles ?? []) {
        file.size = length * 2;
      }
    });
    server = await app.start();
    await blocked(server.client, source.id);
    if (damaged) {
      const path = join(app.downloadPath, source.filename);
      const { size } = await stat(path);
      await writeFile(path, Buffer.alloc(size, 7), { flag: "r+" });
    }
    success(await server.client.torrents({ id: source.id }).verify.post());
    if (damaged) {
      expect(await detailOf(server.client, source.id)).toMatchObject({
        storageIssue: { kind: "modified-files" },
      });
      return;
    }
    await completes(server.client, source.id);
  },
  60_000,
);

test.each([
  { folder: "with all its data", moved: true },
  { folder: "without its data", moved: false },
])(
  "an unfinished torrent located in a folder $folder",
  async ({ moved }) => {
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
    success(await torrent.locate.post({ downloadPath: moved ? found : empty }));
    if (!moved) {
      expect(await detailOf(server.client, source.id)).toMatchObject({
        storageIssue: { kind: "modified-files" },
      });
      return;
    }
    await completes(server.client, source.id);
  },
  60_000,
);
