import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored } from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { verifiedRecords } from "../helpers/storage";
import { torrentFile } from "../helpers/torrent-files";

test("removal preserves data unless explicitly requested and never deletes unrelated files", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const path = join(app.downloadPath, source.filename);
  const unrelated = join(app.downloadPath, "notes.txt");
  await Bun.write(unrelated, "Keep this file");
  success(await client.torrents({ id: source.id }).delete({ deleteFiles: false }));
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  expect(new Uint8Array(await Bun.file(path).bytes())).toEqual(new Uint8Array(source.bytes));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await client.torrents({ id: source.id }).delete({ deleteFiles: true }));
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  expect(await Bun.file(path).exists()).toBe(false);
  expect(await Bun.file(unrelated).text()).toBe("Keep this file");
  // The engine's hidden parts file goes with the data.
  expect(await readdir(app.downloadPath)).toEqual(["notes.txt"]);
});

const heldServer = "tests/helpers/servers/held-selection-server.ts";

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];
type Peer = Awaited<ReturnType<typeof peer>>;

const seeding = (client: Client, { id }: Peer) =>
  waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding",
  );

async function changedWhileClosed(app: Application, source: Peer, changed: Uint8Array) {
  const server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(server.client, source);
  await waitFor(
    () => verifiedRecords(app.directory, source.id),
    (files) => files.length === 1 && files.every(Boolean),
  );
  await server.stop();
  const path = join(app.downloadPath, source.filename);
  await Bun.write(path, changed);
  const { client } = await app.start();
  return { client, path, torrent: client.torrents({ id: source.id }) };
}

const changedSince = {
  status: 409,
  value: { detail: expect.stringContaining("changed since this torrent used it") },
};

test.each([
  { change: (bytes: Uint8Array) => new Uint8Array(randomBytes(bytes.length)), state: "replaced" },
  {
    change: (bytes: Uint8Array) => new Uint8Array(bytes).fill(0, 0, 16_384),
    state: "damaged",
  },
])(
  "a file $state while the app was closed is not deleted, and repairing the download still works",
  async ({ change }) => {
    await using source = await peer();
    await using app = await application();
    const changed = change(source.bytes);
    const { client, path, torrent } = await changedWhileClosed(app, source, changed);
    expect((await torrent.delete({ deleteFiles: true })).error).toMatchObject(changedSince);
    expect(await Bun.file(path).bytes()).toEqual(changed);
    success(await torrent.verify.post());
    const refused = await torrent.delete({ deleteFiles: true });
    expect(refused.error).toMatchObject(changedSince);
    expect(JSON.stringify(refused.error?.value)).toContain("Repair the download to replace it");
    expect(await Bun.file(path).bytes()).toEqual(changed);
    expect(success(await torrent.get()).storageIssue?.kind).toBe("modified-files");
    success(await torrent.repair.post());
    success(await torrent.resume.post());
    await seeding(client, source);
    expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(source.bytes));
    success(await torrent.delete({ deleteFiles: true }));
    expect(await Bun.file(path).exists()).toBe(false);
  },
  60_000,
);

test("a file edited after a pause at the end of its download is not deleted", async () => {
  await using source = await peer();
  await using app = await application({ entry: heldServer });
  const held = join(app.directory, "state", "held-selection");
  await Bun.write(held, "");
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(client, source);
  const torrent = client.torrents({ id: source.id });
  success(await torrent.pause.post());
  await rm(held);
  const path = join(app.downloadPath, source.filename);
  const edited = new Uint8Array(source.bytes.length);
  await Bun.write(path, edited);
  success(await torrent.verify.post());
  expect((await torrent.delete({ deleteFiles: true })).error).toMatchObject(changedSince);
  expect(await Bun.file(path).bytes()).toEqual(edited);
}, 60_000);

test("a changed file is not deleted while Verify still runs", async () => {
  await using source = await peer();
  await using app = await application({ entry: "tests/helpers/servers/held-check-server.ts" });
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(client, source);
  const torrent = client.torrents({ id: source.id });
  const path = join(app.downloadPath, source.filename);
  const edited = new Uint8Array(source.bytes.length);
  success(await torrent.pause.post());
  await Bun.write(path, edited);
  await Bun.write(join(app.directory, "state", "held-check"), "");
  const verify = torrent.verify.post();
  await waitFor(
    async () => success(await torrent.get()),
    ({ status }) => status === "checking",
  );
  expect((await torrent.delete({ deleteFiles: true })).error).toMatchObject(changedSince);
  await verify;
  expect(await Bun.file(path).bytes()).toEqual(edited);
}, 60_000);

test("a file changed after Verify read it is not deleted", async () => {
  await using source = await peer();
  await using app = await application({ entry: "tests/helpers/servers/vanishing-file-server.ts" });
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(client, source);
  const torrent = client.torrents({ id: source.id });
  success(await torrent.pause.post());
  await Bun.sleep(2000);
  const path = join(app.downloadPath, source.filename);
  const marker = join(app.directory, "state", "edited-file");
  await Bun.write(marker, path);
  success(await torrent.verify.post());
  expect(await Bun.file(marker).exists()).toBe(false);
  expect((await torrent.delete({ deleteFiles: true })).status).toBe(409);
  await Bun.sleep(2000);
  expect((await torrent.delete({ deleteFiles: true })).status).toBe(409);
  expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(source.bytes.length));
}, 60_000);

test("a changed file that the user located again is deleted with its torrent", async () => {
  await using source = await peer();
  await using app = await application();
  const changed = new Uint8Array(randomBytes(source.bytes.length));
  const { path, torrent } = await changedWhileClosed(app, source, changed);
  expect(success(await torrent.get()).storageIssue?.kind).toBe("modified-files");
  success(await torrent.locate.post({ downloadPath: app.downloadPath }));
  success(await torrent.delete({ deleteFiles: true }));
  expect(await Bun.file(path).exists()).toBe(false);
}, 60_000);

test("a file that the engine is still writing is deleted with its torrent", async () => {
  await using source = await peer(4 * 1024 * 1024);
  await using app = await application();
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 256 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const torrent = client.torrents({ id: source.id });
  const { progress } = await waitFor(
    async () => success(await torrent.get()),
    (detail) => (detail.progress ?? 0) > 0.3,
    30_000,
  );
  expect(progress).toBeLessThan(1);
  success(await torrent.delete({ deleteFiles: true }));
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(false);
}, 60_000);

test("a torrent removed with its data as soon as its drive is back can be added again", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(server.client, source);
  success(await server.client.torrents({ id: source.id }).pause.post());
  await server.stop();
  changeStored(app.directory, source.id, (entry) => {
    if (entry.storageRoot) {
      entry.storageRoot.dev += 1;
    }
  });
  const unplugged = join(app.directory, "unplugged");
  await rename(app.downloadPath, unplugged);
  server = await app.start();
  const torrent = server.client.torrents({ id: source.id });
  expect(success(await torrent.host.get()).storageIssue?.kind).toBe("storage-unavailable");
  await rename(unplugged, app.downloadPath);
  success(await torrent.delete({ deleteFiles: true }));
  const path = join(app.downloadPath, source.filename);
  expect(await Bun.file(path).exists()).toBe(false);
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(server.client, source);
  expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(source.bytes));
}, 60_000);

test("a file that the user put in the place of a skipped file is not deleted", async () => {
  await using app = await application();
  let server = await app.start();
  const folder = join(app.downloadPath, "Season");
  const own = new Uint8Array(randomBytes(32_768));
  await Bun.write(join(folder, "1.mkv"), randomBytes(65_536));
  await Bun.write(join(folder, "2.mkv"), randomBytes(65_536));
  success(
    await server.client["torrent-creation"].post({
      comment: "",
      path: folder,
      pieceSize: "16384",
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const [torrent] = await waitFor(
    async () => success(await server.client.state.get()).torrents,
    ([created]) => created?.status === "seeding",
  );
  const id = torrent?.id ?? "";
  success(await server.client.torrents({ id }).pause.post());
  await server.stop();
  changeStored(app.directory, id, (entry) => {
    entry.detail.files = entry.detail.files.map((file) =>
      file.name === "2.mkv" ? { ...file, downloaded: 0, priority: "skip", progress: 0 } : file,
    );
    entry.storageFiles = entry.storageFiles?.filter(({ path }) => !path.endsWith("2.mkv"));
  });
  await Bun.write(join(folder, "2.mkv"), own);
  server = await app.start();
  success(await server.client.torrents({ id }).delete({ deleteFiles: true }));
  expect(await readdir(folder)).toEqual(["2.mkv"]);
  expect(await Bun.file(join(folder, "2.mkv")).bytes()).toEqual(own);
}, 60_000);

const longerThan = (bytes: Uint8Array) => new Uint8Array(randomBytes(bytes.length + 1000));

test("a partial file overwritten by a longer one is not deleted", async () => {
  await using source = await peer();
  await using app = await application();
  const server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(server.client, source);
  success(await server.client.torrents({ id: source.id }).pause.post());
  await server.stop();
  changeStored(app.directory, source.id, (entry) => {
    entry.detail.files = entry.detail.files.map((file) => ({
      ...file,
      downloaded: file.length / 2,
      progress: 0.5,
    }));
    entry.storageFiles = entry.storageFiles?.map((file) => ({ ...file, complete: false }));
  });
  const path = join(app.downloadPath, source.filename);
  const longer = longerThan(source.bytes);
  await Bun.write(path, longer);
  const { client } = await app.start();
  const removed = await client.torrents({ id: source.id }).delete({ deleteFiles: true });
  expect(await Bun.file(path).bytes()).toEqual(longer);
  expect(removed.error).toMatchObject(changedSince);
}, 60_000);

test("a file that became longer is named by verify, repair and locate, and never deleted", async () => {
  await using source = await peer();
  await using app = await application();
  const longer = longerThan(source.bytes);
  const { path, torrent } = await changedWhileClosed(app, source, longer);
  const refused = [
    await torrent.verify.post(),
    await torrent.repair.post(),
    await torrent.locate.post({ downloadPath: app.downloadPath }),
  ];
  for (const { error } of refused) {
    expect(error).toMatchObject({
      status: 409,
      value: { detail: expect.stringContaining(`${source.filename} is longer`) },
    });
  }
  expect((await torrent.delete({ deleteFiles: true })).error).toMatchObject(changedSince);
  expect(await Bun.file(path).bytes()).toEqual(longer);
}, 60_000);

test("locating files that fails leaves the torrent as it was", async () => {
  const added = await torrentFile("Movie.mkv");
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.file.post({ file: added.file, paused: "true" }));
  const library = join(app.directory, "library");
  await mkdir(library);
  const path = join(library, added.name);
  const longer = longerThan(added.bytes);
  await Bun.write(path, longer);
  const torrent = client.torrents({ id: added.id });
  const located = await torrent.locate.post({ downloadPath: library });
  expect(located.status).toBe(409);
  expect(success(await torrent.host.get())).toMatchObject({
    savePath: app.downloadPath,
    storageIssue: null,
  });
  expect(success(await torrent.get())).toMatchObject({ error: null, status: "paused" });
  success(await torrent.delete({ deleteFiles: true }));
  expect(await Bun.file(path).bytes()).toEqual(longer);
}, 60_000);
