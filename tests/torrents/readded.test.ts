import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import type { FileStats, TorrentDetail } from "../../src/api/modules/torrents/helpers/types";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { addAgainAsVersion060, storedTorrent } from "../helpers/double-claim";
import { waitFor } from "../helpers/poll";
import { changeRetainedDevice } from "../helpers/storage";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

function settled(client: Client, id: string) {
  return waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.error !== null || torrent.status === "seeding",
  );
}

async function seedFile(client: Client, path: string, pieceSize: "16384" | "65536") {
  const created = success(
    await client["torrent-creation"].post({
      comment: "",
      path,
      pieceSize,
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const bytes = await created.torrent.arrayBuffer();
  const { infoHash } = await parseTorrent(new Uint8Array(bytes));
  expect((await settled(client, infoHash)).status).toBe("seeding");
  const { savePath } = success(await client.torrents({ id: infoHash }).host.get());
  return { file: new File([bytes], "Shared.torrent"), id: infoHash, savePath };
}

test.each([
  { held: "paused", paused: "true" as const },
  { held: "waiting in the queue", paused: "false" as const },
])(
  "a removed torrent added again $held cannot take a file that another torrent has claimed since",
  async ({ paused }) => {
    await using app = await application();
    let server = await app.start();
    const path = join(app.downloadPath, "Shared.bin");
    const data = new Uint8Array(randomBytes(64 * 1024));
    await Bun.write(path, data);
    const removed = await seedFile(server.client, path, "16384");
    success(await server.client.torrents({ id: removed.id }).delete({ deleteFiles: false }));
    const owner = await seedFile(server.client, path, "65536");
    success(
      await server.client.settings.patch({
        queue: { enabled: true, maxActive: 1, maxDownloads: 1, maxSeeds: 1 },
      }),
    );
    const again = await server.client.torrents.file.post({
      downloadPath: removed.savePath,
      file: removed.file,
      paused,
    });
    await server.stop();
    server = await app.start();
    const restarted = await settled(server.client, owner.id);
    const deleted = await server.client.torrents({ id: removed.id }).delete({ deleteFiles: true });
    expect({
      addedAgain: again.error,
      deleted: deleted.status,
      fileKept: await Bun.file(path).exists(),
      owner: { error: restarted.error, status: restarted.status },
    }).toMatchObject({
      addedAgain: {
        status: 409,
        value: { detail: "These files are already used by another torrent" },
      },
      deleted: 404,
      fileKept: true,
      owner: { error: null, status: "seeding" },
    });
    expect(await Bun.file(path).bytes()).toEqual(data);
  },
  60_000,
);

test("a removed torrent added again takes back its kept file when no other torrent uses it", async () => {
  await using app = await application();
  let server = await app.start();
  const path = join(app.downloadPath, "Shared.bin");
  const data = new Uint8Array(randomBytes(64 * 1024));
  await Bun.write(path, data);
  const removed = await seedFile(server.client, path, "16384");
  success(await server.client.torrents({ id: removed.id }).delete({ deleteFiles: false }));
  success(
    await server.client.torrents.file.post({
      downloadPath: removed.savePath,
      file: removed.file,
      paused: "true",
    }),
  );
  await server.stop();
  server = await app.start();
  success(await server.client.torrents({ id: removed.id }).resume.post());
  expect(await settled(server.client, removed.id)).toMatchObject({
    error: null,
    status: "seeding",
  });
  expect(await Bun.file(path).bytes()).toEqual(data);
}, 60_000);

test("a removed torrent added again has its kept file checked, even under another drive identity", async () => {
  await using app = await application();
  let server = await app.start();
  const path = join(app.downloadPath, "Shared.bin");
  const data = new Uint8Array(randomBytes(64 * 1024));
  await Bun.write(path, data);
  const removed = await seedFile(server.client, path, "16384");
  success(await server.client.torrents({ id: removed.id }).delete({ deleteFiles: false }));
  await server.stop();
  await writeFile(path, data.with(0, 255 - (data[0] ?? 0)));
  const { mtimeMs } = await stat(path);
  changeRetainedDevice(join(app.directory, "state", "tofu.sqlite"), removed.id, mtimeMs);
  server = await app.start();
  success(
    await server.client.torrents.file.post({
      downloadPath: removed.savePath,
      file: removed.file,
      paused: "false",
    }),
  );
  const checked = await waitFor(
    async () => success(await server.client.torrents({ id: removed.id }).get()),
    ({ status }) => status === "idle" || status === "seeding",
  );
  expect(checked).toMatchObject({ error: null, progress: 0.75, status: "idle" });
}, 60_000);

async function doubleClaim(
  app: Awaited<ReturnType<typeof application>>,
  refused: Parameters<typeof addAgainAsVersion060>[3],
  changed?: (file: FileStats, path: string) => Partial<TorrentDetail>,
) {
  const server = await app.start();
  const path = join(app.downloadPath, "Shared.bin");
  const data = new Uint8Array(randomBytes(64 * 1024));
  await Bun.write(path, data);
  const added = await seedFile(server.client, path, "16384");
  const row = storedTorrent(app.directory, added.id);
  success(await server.client.torrents({ id: added.id }).delete({ deleteFiles: false }));
  const owner = await seedFile(server.client, path, "65536");
  await server.stop();
  const [file] = (JSON.parse(row.value) as StoredEntry).detail.files;
  addAgainAsVersion060(
    app.directory,
    row,
    owner.id,
    refused,
    file && changed?.({ ...file, downloaded: 0, progress: 0 }, path),
  );
  return { addedId: added.id, data, ownerId: owner.id, path };
}

test.each([{ refused: "neither" as const }, { refused: "owner" as const }])(
  "a file claimed twice by an earlier version survives both torrents, with $refused refused before",
  async ({ refused }) => {
    await using app = await application();
    const { addedId, data, ownerId, path } = await doubleClaim(app, refused);
    let server = await app.start();

    async function expectBlocked(id: string, otherId: string) {
      success(await server.client.torrents({ id }).resume.post());
      const { error, status } = await settled(server.client, id);
      expect(status).toBe("error");
      expect(error).toContain("already used by another torrent: Shared.bin");
      expect(error).toContain(otherId.slice(0, 8));
      expect(await Bun.file(path).bytes()).toEqual(data);
    }

    await expectBlocked(addedId, ownerId);
    await expectBlocked(ownerId, addedId);
    await server.stop();
    server = await app.start();
    await expectBlocked(addedId, ownerId);
    await expectBlocked(ownerId, addedId);
    success(await server.client.torrents({ id: addedId }).delete({ deleteFiles: true }));
    expect(await Bun.file(path).bytes()).toEqual(data);
    success(await server.client.torrents({ id: ownerId }).resume.post());
    expect(await settled(server.client, ownerId)).toMatchObject({
      error: null,
      progress: 1,
      status: "seeding",
    });
  },
  60_000,
);

test.each([{ refused: "added again" as const }, { refused: "owner" as const }])(
  "the torrent added again takes over the file once its owner is removed, with $refused refused before",
  async ({ refused }) => {
    await using app = await application();
    const { addedId, data, ownerId, path } = await doubleClaim(app, refused);
    const { client } = await app.start();
    await settled(client, ownerId);
    success(await client.torrents({ id: ownerId }).delete({ deleteFiles: false }));
    success(await client.torrents({ id: addedId }).resume.post());
    expect(await settled(client, addedId)).toMatchObject({
      error: null,
      progress: 1,
      status: "seeding",
    });
    expect(await Bun.file(path).bytes()).toEqual(data);
  },
  60_000,
);

test.each([
  { changed: () => ({}), state: "in the same folder" },
  {
    changed: (file: FileStats) => ({
      downloaded: null,
      files: [{ ...file, downloaded: null, progress: null }],
      progress: null,
      verifiedPieces: null,
    }),
    state: "with unknown progress since its drive was away",
  },
  {
    changed: (_file: FileStats, path: string) => ({ savePath: join(path, "unreachable") }),
    state: "in a folder that cannot be read",
  },
])(
  "a torrent that was only refused a file, $state, does not block its owner",
  async ({ changed }) => {
    await using app = await application();
    const { ownerId, path } = await doubleClaim(app, "added again", changed);
    let server = await app.start();
    expect(await settled(server.client, ownerId)).toMatchObject({ error: null, status: "seeding" });
    await server.stop();
    server = await app.start();
    expect(await settled(server.client, ownerId)).toMatchObject({ error: null, status: "seeding" });
    success(await server.client.torrents({ id: ownerId }).delete({ deleteFiles: true }));
    expect(await Bun.file(path).exists()).toBe(false);
  },
  60_000,
);
