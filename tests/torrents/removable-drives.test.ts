import { expect, test } from "bun:test";
import { rename, stat, utimes } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored, storedTorrent } from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import {
  hardLinklessVolumeSupported,
  smallVolume,
  smallVolumeSupported,
} from "../helpers/small-volume";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

const length = 4 * 1024 * 1024;
const removable = test.skipIf(!(smallVolumeSupported && hardLinklessVolumeSupported));

async function detailOf(client: Client, id: string) {
  return success(await client.torrents({ id }).get());
}

async function settled(client: Client, id: string) {
  return await waitFor(
    async () => await detailOf(client, id),
    ({ error, status, storageIssue }) =>
      error !== null || storageIssue !== null || status === "seeding",
    30_000,
  );
}

async function partly(client: Client, magnet: string, id: string) {
  success(await client.settings.patch({ downloadLimit: 1024 * 1024 }));
  success(await client.torrents.post({ paused: false, source: magnet }));
  await waitFor(
    async () => await detailOf(client, id),
    ({ downloaded }) => (downloaded ?? 0) > length / 4,
  );
}

async function useFolder(client: Client, downloadPath: string) {
  success(await client.destinations({ id: "default" }).put({ downloadPath, name: "Drive" }));
}

async function foreignFile(path: string, content: Buffer, date?: Date) {
  const other = `${path}.other`;
  await Bun.write(other, content);
  if (date) {
    await utimes(other, date, date);
  }
  await rename(other, path);
}

function forgetCreationTimes(directory: string, id: string) {
  changeStored(directory, id, (entry) => {
    for (const file of entry.storageFiles ?? []) {
      file.birthtimeMs = undefined;
    }
  });
}

removable.each([
  { record: "this version", older: false },
  { record: "an earlier version", older: true },
])(
  "torrents recorded by $record continue when their FAT drive returns",
  async ({ older }) => {
    await using finished = await peer(1024 * 1024, "Finished.mkv");
    await using unfinished = await peer(length, "Unfinished.mkv");
    await using drive = await smallVolume({ hardLinks: false });
    await using app = await application();
    let server = await app.start();
    await useFolder(server.client, join(drive.path, "library"));
    success(await server.client.torrents.post({ paused: false, source: finished.magnet }));
    expect(await settled(server.client, finished.id)).toMatchObject({ status: "seeding" });
    await partly(server.client, unfinished.magnet, unfinished.id);
    await server.stop();
    if (older) {
      forgetCreationTimes(app.directory, finished.id);
      forgetCreationTimes(app.directory, unfinished.id);
    }
    await drive.disconnect();
    drive.connect();

    server = await app.start();
    success(await server.client.settings.patch({ downloadLimit: 0 }));
    const healthy = { error: null, status: "seeding", storageIssue: null };
    expect(await settled(server.client, finished.id)).toMatchObject(healthy);
    expect(await settled(server.client, unfinished.id)).toMatchObject(healthy);
    const { storageFiles } = JSON.parse(storedTorrent(app.directory, finished.id).value);
    expect(storageFiles).toMatchObject([{ birthtimeMs: expect.any(Number), complete: true }]);
  },
  90_000,
);

removable(
  "a paused download continues when its FAT drive was unplugged and returns",
  async () => {
    await using source = await peer(length, "Paused.mkv");
    await using drive = await smallVolume({ hardLinks: false });
    await using app = await application();
    const { client } = await app.start();
    await useFolder(client, join(drive.path, "library"));
    await partly(client, source.magnet, source.id);
    success(await client.torrents({ id: source.id }).pause.post());
    await drive.disconnect();
    drive.connect();
    success(await client.settings.patch({ downloadLimit: 0 }));
    success(await client.torrents({ id: source.id }).resume.post());
    expect(await settled(client, source.id)).toMatchObject({
      error: null,
      status: "seeding",
      storageIssue: null,
    });
  },
  90_000,
);

removable.each([
  { change: "another size", complete: true, sameDate: true, size: length / 2 },
  { change: "another date", complete: true, sameDate: false, size: length },
  { change: "the same size and date", complete: true, sameDate: true, size: length },
  { change: "more data than was downloaded", complete: false, sameDate: false, size: length },
])(
  "a file with $change that replaced one on a FAT drive stops its torrent",
  async ({ complete, sameDate, size }) => {
    await using source = await peer(length, "Replaced.mkv");
    await using drive = await smallVolume({ hardLinks: false });
    await using app = await application();
    let server = await app.start();
    const folder = join(drive.path, "library");
    await useFolder(server.client, folder);
    if (complete) {
      success(await server.client.torrents.post({ paused: false, source: source.magnet }));
      expect(await settled(server.client, source.id)).toMatchObject({ status: "seeding" });
    } else {
      await partly(server.client, source.magnet, source.id);
    }
    await server.stop();
    const path = join(folder, source.filename);
    const foreign = Buffer.alloc(size, 7);
    await foreignFile(path, foreign, sameDate ? (await stat(path)).mtime : undefined);
    await drive.disconnect();
    drive.connect();

    server = await app.start();
    expect(await settled(server.client, source.id)).toMatchObject({
      storageIssue: { kind: "modified-files" },
    });
    await server.stop();
    expect(foreign.equals(await Bun.file(path).bytes())).toBe(true);
  },
  90_000,
);

test("another file with the same size and date on the computer's own drive stops its torrent", async () => {
  await using source = await peer(undefined, "Replaced.mkv");
  await using app = await application();
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  expect(await settled(server.client, source.id)).toMatchObject({ status: "seeding" });
  await server.stop();
  const path = join(app.downloadPath, source.filename);
  await foreignFile(path, Buffer.alloc(source.bytes.length, 7), (await stat(path)).mtime);
  server = await app.start();
  expect(await settled(server.client, source.id)).toMatchObject({
    storageIssue: { kind: "modified-files" },
  });
});
