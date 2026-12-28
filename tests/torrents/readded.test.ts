import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, link, mkdir, stat, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { $ } from "bun";
import parseTorrent from "parse-torrent";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import type { StoredFileIdentity } from "../../src/api/modules/torrents/helpers/storage";
import type { FileStats, TorrentDetail } from "../../src/api/modules/torrents/helpers/types";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import {
  addAgainAsVersion060,
  changeStored,
  storedTorrent,
  torrentUpdates,
} from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { changeRetainedDevice } from "../helpers/storage";
import { torrentFile } from "../helpers/torrent-files";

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
        value: {
          detail: expect.stringContaining("already used by another torrent: Shared.bin"),
        },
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
  names: [string, ...string[]] = ["Shared.bin"],
) {
  const server = await app.start();
  const path = join(app.downloadPath, ...names);
  const source = join(app.downloadPath, names[0]);
  const data = new Uint8Array(randomBytes(64 * 1024));
  await Bun.write(path, data);
  const added = await seedFile(server.client, source, "16384");
  const row = storedTorrent(app.directory, added.id);
  success(await server.client.torrents({ id: added.id }).delete({ deleteFiles: false }));
  const owner = await seedFile(server.client, source, "65536");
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

test("a path that differs only by case does not delete the file of another torrent", async () => {
  await using app = await application();
  const { addedId, data, path } = await doubleClaim(app, "neither", (file) => ({
    files: [{ ...file, path: "shared.bin" }],
  }));
  const { client } = await app.start();
  success(await client.torrents({ id: addedId }).delete({ deleteFiles: true }));
  expect(await Bun.file(path).bytes()).toEqual(data);
}, 60_000);

test.each([
  {
    change: (directory: string, id: string) =>
      changeStored(directory, id, (entry) => {
        entry.detail.files = entry.detail.files.map((file) => ({ ...file, priority: "skip" }));
        entry.storageFiles = [];
      }),
    changed: "is no longer selected",
  },
  {
    change: (_directory: string, _id: string, path: string) =>
      utimes(path, new Date(), new Date(Date.now() - 86_400_000)),
    changed: "has a new modification time",
  },
])(
  "a file that its refused owner downloaded and that $changed is not deleted with another torrent",
  async ({ change }) => {
    await using app = await application();
    const { addedId, data, ownerId, path } = await doubleClaim(app, "owner");
    await change(app.directory, ownerId, path);
    const { client } = await app.start();
    const refused = await client.torrents({ id: addedId }).delete({ deleteFiles: true });
    expect(await Bun.file(path).bytes()).toEqual(data);
    expect(refused.error).toMatchObject({
      status: 409,
      value: { detail: expect.stringContaining(ownerId.slice(0, 8)) },
    });
    success(await client.torrents({ id: ownerId }).delete({ deleteFiles: false }));
    success(await client.torrents({ id: addedId }).verify.post());
    success(await client.torrents({ id: addedId }).delete({ deleteFiles: true }));
    expect(await Bun.file(path).exists()).toBe(false);
  },
  60_000,
);

test("removing a refused owner with its data deletes its file once no other torrent uses it", async () => {
  await using app = await application();
  const { addedId, ownerId, path } = await doubleClaim(app, "owner");
  const { client } = await app.start();
  success(await client.torrents({ id: addedId }).delete({ deleteFiles: false }));
  success(await client.torrents({ id: ownerId }).delete({ deleteFiles: true }));
  expect(await Bun.file(path).exists()).toBe(false);
}, 60_000);

function changePartial(
  directory: string,
  id: string,
  record: Partial<StoredFileIdentity> | null,
  version060 = false,
) {
  changeStored(directory, id, (entry) => {
    entry.validateRetained = version060 ? undefined : entry.validateRetained;
    entry.detail.files = entry.detail.files.map((file) => ({
      ...file,
      downloaded: file.length / 2,
      progress: 0.5,
    }));
    entry.storageFiles = record
      ? (entry.storageFiles ?? []).map((file) => ({ ...file, ...record }))
      : [];
  });
}

test.each([
  {
    change: (_directory: string, _id: string, path: string) =>
      utimes(path, new Date(), new Date(Date.now() - 86_400_000)),
    state: "changed since",
  },
  {
    change: (directory: string, id: string) =>
      changePartial(directory, id, { complete: false, mtimeMs: 1 }),
    state: "was completed by another torrent",
  },
  {
    change: (directory: string, id: string) =>
      changePartial(directory, id, { complete: false }, true),
    state: "was completed by another torrent and recorded again by a restart of version 0.6.0",
  },
  {
    change: (directory: string, id: string) => changePartial(directory, id, null),
    state: "was never recorded",
  },
])(
  "removing a refused owner with its data says so when its file $state",
  async ({ change }) => {
    await using app = await application();
    const { addedId, data, ownerId, path } = await doubleClaim(app, "owner");
    await change(app.directory, ownerId, path);
    let server = await app.start();
    success(await server.client.torrents({ id: addedId }).delete({ deleteFiles: false }));
    await server.stop();
    server = await app.start();
    const refused = await server.client.torrents({ id: ownerId }).delete({ deleteFiles: true });
    expect(refused.status).toBe(409);
    expect(await Bun.file(path).bytes()).toEqual(data);
    success(await server.client.torrents({ id: ownerId }).delete({ deleteFiles: false }));
  },
  60_000,
);

async function addedAgainPaused(app: Awaited<ReturnType<typeof application>>) {
  const server = await app.start();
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
  return { data, id: removed.id, path, savePath: removed.savePath };
}

async function moveToArchive(client: Client, id: string, downloadPath: string) {
  const category = success(await client.destinations.post({ downloadPath, name: "Archive" }));
  return await client
    .torrents({ id })
    .organization.put({ autoManaged: true, categoryId: category.id, tags: [] });
}

test.each([
  {
    act: async (client: Client, id: string, savePath: string) =>
      success(await client.torrents({ id }).locate.post({ downloadPath: savePath })),
    action: "located in its own folder",
    kept: ["downloads", "Shared.bin"],
  },
  {
    act: async (client: Client, id: string, savePath: string) =>
      success(await moveToArchive(client, id, join(savePath, "..", "archive"))),
    action: "moved",
    kept: ["archive", "Shared.bin"],
  },
  {
    act: async (client: Client, id: string) =>
      success(
        await client.torrents({ id }).rename.post({ name: "Renamed.bin", path: "Shared.bin" }),
      ),
    action: "renamed",
    kept: ["downloads", "Renamed.bin"],
  },
])(
  "a removed torrent added again keeps its file when it is $action after a restart",
  async ({ act, kept }) => {
    await using app = await application();
    const { data, id, savePath } = await addedAgainPaused(app);
    const { client } = await app.start();
    await act(client, id, savePath);
    success(await client.torrents({ id }).resume.post());
    expect(await settled(client, id)).toMatchObject({ error: null, status: "seeding" });
    const path = join(app.directory, ...kept);
    expect(await Bun.file(path).bytes()).toEqual(data);
    success(await client.torrents({ id }).delete({ deleteFiles: true }));
    expect(await Bun.file(path).exists()).toBe(false);
  },
  60_000,
);

test("a removed torrent added again does not move a file that replaced its own", async () => {
  await using app = await application();
  const { data, id, path } = await addedAgainPaused(app);
  const replaced = new Uint8Array(randomBytes(data.length));
  await Bun.write(path, replaced);
  const { client } = await app.start();
  const moved = await moveToArchive(client, id, join(app.directory, "archive"));
  expect(moved.error).toMatchObject({
    status: 409,
    value: { detail: expect.stringContaining("not the one that the torrent used") },
  });
  expect(await Bun.file(path).bytes()).toEqual(replaced);
}, 60_000);

test.each([
  { kept: "replaced" },
  { kept: "unchanged" },
  { kept: "replaced after version 0.6.0 restarted too" },
])(
  "a magnet added again and restarted before its metadata finds its kept file $kept",
  async ({ kept }) => {
    await using source = await peer();
    await using app = await application();
    let server = await app.start();
    const path = join(app.downloadPath, source.filename);
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    expect(await settled(server.client, source.id)).toMatchObject({ error: null });
    success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: false }));
    success(await server.client.torrents.post({ paused: true, source: source.magnet }));
    await server.stop();
    const replaced = new Uint8Array(randomBytes(source.bytes.length));
    if (kept !== "unchanged") {
      await Bun.write(path, replaced);
    }
    if (kept.includes("0.6.0")) {
      changeStored(app.directory, source.id, (entry) => {
        entry.storageFiles = [];
        entry.validateRetained = undefined;
      });
    }
    server = await app.start();
    success(await server.client.torrents({ id: source.id }).resume.post());
    const { error, status } = await settled(server.client, source.id);
    expect({ bytes: await Bun.file(path).bytes(), error, status }).toEqual(
      kept === "unchanged"
        ? { bytes: new Uint8Array(source.bytes), error: null, status: "seeding" }
        : {
            bytes: replaced,
            error: expect.stringContaining("A file already exists at"),
            status: "error",
          },
    );
  },
  60_000,
);

test.each([{ kept: "replaced" }, { kept: "replaced without a record" }, { kept: "unchanged" }])(
  "removing a torrent added again with its data finds its kept file $kept",
  async ({ kept }) => {
    await using app = await application();
    const { data, id, path } = await addedAgainPaused(app);
    const replaced = new Uint8Array(randomBytes(data.length));
    if (kept !== "unchanged") {
      await Bun.write(path, replaced);
    }
    if (kept.endsWith("record")) {
      changeStored(app.directory, id, (entry) => {
        entry.storageFiles = [];
      });
    }
    const { client } = await app.start();
    const removed = await client.torrents({ id }).delete({ deleteFiles: true });
    if (kept === "unchanged") {
      success(removed);
      expect(await Bun.file(path).exists()).toBe(false);
      return;
    }
    expect(removed.error).toMatchObject({
      status: 409,
      value: { detail: expect.stringContaining("changed since this torrent used it") },
    });
    expect(await Bun.file(path).bytes()).toEqual(replaced);
    success(await client.torrents({ id }).delete({ deleteFiles: false }));
  },
  60_000,
);

test("a torrent added again whose move fails still refuses a file that replaced its own", async () => {
  await using app = await application();
  const { data, id, path } = await addedAgainPaused(app);
  const { client } = await app.start();
  torrentUpdates(app.directory, false);
  const moved = await moveToArchive(client, id, join(app.directory, "archive"));
  torrentUpdates(app.directory, true);
  expect(moved.error).not.toBeNull();
  expect(await Bun.file(path).bytes()).toEqual(data);
  const replaced = new Uint8Array(randomBytes(data.length));
  await Bun.write(path, replaced);
  success(await client.torrents({ id }).resume.post());
  const { error, status } = await settled(client, id);
  expect({ bytes: await Bun.file(path).bytes(), error, status }).toEqual({
    bytes: replaced,
    error: expect.stringContaining("A file already exists at"),
    status: "error",
  });
}, 60_000);

async function neverStarted(app: Awaited<ReturnType<typeof application>>, client: Client) {
  const torrent = await torrentFile("Movie.mkv");
  success(await client.torrents.file.post({ file: torrent.file, paused: "true" }));
  const path = join(app.downloadPath, torrent.name);
  const data = new Uint8Array(randomBytes(torrent.bytes.length));
  await Bun.write(path, data);
  return { data, id: torrent.id, path };
}

test("a torrent that never started does not move a file that it never had", async () => {
  await using app = await application();
  const { client } = await app.start();
  const { data, id, path } = await neverStarted(app, client);
  const moved = await moveToArchive(client, id, join(app.directory, "archive"));
  expect(await Bun.file(path).bytes()).toEqual(data);
  expect(moved.error).toMatchObject({
    status: 409,
    value: { detail: expect.stringContaining("not the one that the torrent used") },
  });
}, 60_000);

test("repairing a torrent that was refused a file leaves that file in its place", async () => {
  await using app = await application();
  const { client } = await app.start();
  const { data, id, path } = await neverStarted(app, client);
  await link(path, join(app.directory, "Other link.mkv"));
  success(await client.torrents({ id }).resume.post());
  expect((await settled(client, id)).error).toContain("A file already exists at");
  const repaired = await client.torrents({ id }).repair.post();
  expect(await Bun.file(path).exists()).toBe(true);
  expect(await Bun.file(path).bytes()).toEqual(data);
  expect(repaired.error).toMatchObject({
    status: 409,
    value: { detail: expect.stringContaining("Locate the files") },
  });
}, 60_000);

test.skipIf(process.platform === "win32")(
  "a file in an unreadable folder stays reserved to the refused torrent that downloaded it",
  async () => {
    await using app = await application();
    const { addedId, ownerId, path } = await doubleClaim(app, "owner", undefined, [
      "Season",
      "Shared.bin",
    ]);
    changeStored(app.directory, addedId, (entry) => {
      entry.storageFiles = [];
    });
    const { client } = await app.start();
    await using access = new AsyncDisposableStack();
    access.defer(() => chmod(dirname(path), 0o755));
    await chmod(dirname(path), 0);
    success(await client.torrents({ id: addedId }).resume.post());
    expect((await settled(client, addedId)).error).toContain(ownerId.slice(0, 8));
  },
  60_000,
);

async function vfatDrive(directory: string) {
  const image = join(directory, "drive.img");
  const path = join(directory, "drive");
  const owner = `uid=${process.getuid?.()},gid=${process.getgid?.()}`;
  await mkdir(path);
  await $`truncate -s 64M ${image}`;
  await $`mkfs.vfat ${image}`.quiet();
  await $`sudo -n mount -o loop,${owner} ${image} ${path}`;
  return {
    path,
    [Symbol.asyncDispose]: async () => {
      await $`sudo -n umount --lazy ${path}`;
    },
  };
}

test.skipIf(!(process.platform === "linux" && process.env.CI))(
  "on a drive that ignores case, a torrent does not delete the file of another torrent",
  async () => {
    await using app = await application();
    await using drive = await vfatDrive(app.directory);
    const server = await app.start();
    const path = join(drive.path, "Movie.mkv");
    const other = await torrentFile("movie.mkv");
    const data = new Uint8Array(randomBytes(other.bytes.length));
    await Bun.write(path, data);
    const owner = await seedFile(server.client, path, "16384");
    success(await server.client.torrents({ id: owner.id }).pause.post());
    success(await server.client.torrents.file.post({ file: other.file, paused: "true" }));
    success(
      await server.client.torrents({ id: other.id }).locate.post({ downloadPath: drive.path }),
    );
    success(await server.client.torrents({ id: other.id }).delete({ deleteFiles: true }));
    expect(await Bun.file(path).exists()).toBe(true);
    expect(await Bun.file(path).bytes()).toEqual(data);
    success(await server.client.torrents({ id: owner.id }).delete({ deleteFiles: true }));
    expect(await Bun.file(path).exists()).toBe(false);
    await server.stop();
  },
  60_000,
);
