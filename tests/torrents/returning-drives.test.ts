import { expect, test } from "bun:test";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored, storedTorrent } from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { fatFileSystems, smallVolume } from "../helpers/small-volume";
import { damageSilently, forgetPeers, verifiedRecords } from "../helpers/storage";

type Server = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>;
type Client = Server["client"];
type Source = Awaited<ReturnType<typeof peer>>;

const slowEntry = "tests/helpers/servers/slow-checks-server.ts";
const length = 256 * 1024;

async function setDelay(directory: string, milliseconds: number) {
  await mkdir(join(directory, "state"), { recursive: true });
  await Bun.write(join(directory, "state", "slow-check-ms"), String(milliseconds));
}

async function outcome<T>(request: Promise<T>) {
  const [settled] = await Promise.allSettled([request]);
  return settled.status === "fulfilled" ? settled.value : null;
}

async function markAll(directory: string, id: string) {
  await waitFor(
    () => Promise.resolve(verifiedRecords(directory, id)),
    (marks) => marks.length > 0 && marks.every(Boolean),
    20_000,
  );
}

async function seeded(client: Client, id: string) {
  return await waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding" && torrent.storageIssue === null,
    20_000,
  );
}

async function complete(client: Client, source: Source) {
  success(await client.settings.patch({ downloadLimit: 0 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await seeded(client, source.id);
}

test("a renumbered folder answers before its files are read, shows checking, then seeds", async () => {
  await using source = await peer(length, "Returning.mkv");
  await using app = await application({ entry: slowEntry });
  await setDelay(app.directory, 12_000);
  const firstAt = Date.now();
  let server = await app.start();
  const baselineMs = Date.now() - firstAt;
  await complete(server.client, source);
  await markAll(app.directory, source.id);
  await server.stop();

  changeStored(app.directory, source.id, (entry) => {
    if (entry.storageRoot) {
      entry.storageRoot.dev += 1;
    }
  });
  const secondAt = Date.now();
  server = await app.start();
  const secondMs = Date.now() - secondAt;
  expect(secondMs).toBeLessThan(baselineMs + 3000);

  const checking = success(await server.client.torrents({ id: source.id }).get());
  expect(checking).toMatchObject({ status: "checking", storageIssue: null });
  expect(verifiedRecords(app.directory, source.id)).toEqual([false]);

  await seeded(server.client, source.id);
  await markAll(app.directory, source.id);
  expect(await Bun.file(join(app.downloadPath, source.filename)).bytes()).toEqual(
    new Uint8Array(source.bytes),
  );
}, 45_000);

test("killing the app during Verify files keeps no verified mark and reads again", async () => {
  await using source = await peer(length, "CutVerify.mkv");
  await using app = await application({ entry: slowEntry });
  await setDelay(app.directory, 12_000);
  let server = await app.start();
  await complete(server.client, source);
  await markAll(app.directory, source.id);

  const verifying = outcome(server.client.torrents({ id: source.id }).verify.post());
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "checking",
    5000,
  );
  await Bun.sleep(500);

  server.child.kill("SIGKILL");
  await server.child.exited;
  await Promise.allSettled([server.stop()]);
  expect(verifiedRecords(app.directory, source.id)).toEqual([false]);

  server = await app.start();
  const checking = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "checking",
    6000,
  );
  expect(checking.storageIssue).toBeNull();
  await seeded(server.client, source.id);
  await markAll(app.directory, source.id);
  await verifying;
}, 45_000);

test("Pause during Verify files answers quickly, keeps saved progress, and Resume reads again", async () => {
  await using source = await peer(length, "Paused verify.mkv");
  await using app = await application({ entry: slowEntry });
  const { client } = await app.start();
  await complete(client, source);
  await markAll(app.directory, source.id);

  const verifying = outcome(client.torrents({ id: source.id }).verify.post());
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "checking",
    5000,
  );
  await Bun.sleep(200);
  const pausedAt = Date.now();
  success(await client.torrents({ id: source.id }).pause.post());
  expect(Date.now() - pausedAt).toBeLessThan(2000);
  expect((await verifying)?.status).toBe(409);
  expect(success(await client.torrents({ id: source.id }).get())).toMatchObject({
    status: "paused",
    progress: 1,
  });
  expect(verifiedRecords(app.directory, source.id)).toEqual([false]);

  success(await client.torrents({ id: source.id }).resume.post());
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "checking",
    4000,
  );
  await seeded(client, source.id);
  await markAll(app.directory, source.id);
  expect(await Bun.file(join(app.downloadPath, source.filename)).bytes()).toEqual(
    new Uint8Array(source.bytes),
  );
}, 30_000);

test("an unfinished torrent stops when its returning folder holds a damaged downloaded piece", async () => {
  await using source = await peer(1024 * 1024, "Damaged return.mkv");
  await using app = await application({ entry: slowEntry });
  await setDelay(app.directory, 9000);
  let server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 32 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) >= 64 * 1024 && (torrent.progress ?? 1) < 1,
    20_000,
  );
  await waitFor(
    () =>
      Promise.resolve(
        (JSON.parse(storedTorrent(app.directory, source.id).value) as StoredEntry).storageFiles ??
          [],
      ),
    (files) => files.length > 0,
    20_000,
  );
  await server.stop();

  const path = join(app.downloadPath, source.filename);
  forgetPeers(app.directory, source.id);
  await damageSilently(app.directory, source.id, { path, position: 1 });
  await damageSilently(app.directory, source.id, { path, position: 16 * 1024 + 1 });
  const fileStat = await stat(path);
  changeStored(app.directory, source.id, (entry) => {
    if (entry.storageRoot) {
      entry.storageRoot.dev += 1;
    }
    entry.storageClaimed = true;
    const [file] = entry.storageFiles ?? [];
    if (file) {
      file.birthtimeMs = fileStat.birthtimeMs;
      file.dev = fileStat.dev;
      file.exactIno = undefined;
      file.ino = fileStat.ino;
      file.mtimeMs = fileStat.mtimeMs;
      file.size = fileStat.size;
    }
    entry.detail.storageIssue = {
      detectedAt: Date.now(),
      kind: "storage-unavailable",
      message: "The torrent destination is unavailable.",
      paths: [],
    };
    entry.detail.error = "The torrent destination is unavailable.";
  });
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "checking",
    5000,
  );
  const blocked = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.storageIssue?.kind === "modified-files",
    15_000,
  );
  expect(blocked.status).not.toBe("seeding");
}, 45_000);

test
  .skipIf(process.platform !== "linux")
  .each(fatFileSystems.map((fileSystem) => ({ fileSystem })))(
  "a $fileSystem drive unplugged and plugged in while Tofu runs seeds again without restart or Repair",
  async ({ fileSystem }) => {
    await using source = await peer(length, "Plugged.mkv");
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application({ entry: slowEntry });
    await setDelay(app.directory, 2000);
    const server = await app.start();
    const folder = join(drive.path, "library");
    success(
      await server.client
        .destinations({ id: "default" })
        .put({ downloadPath: folder, name: "Drive" }),
    );
    await complete(server.client, source);
    await markAll(app.directory, source.id);
    const before = success(await server.client.torrents({ id: source.id }).get());
    const path = join(folder, source.filename);
    const bytesBefore = await Bun.file(path).bytes();
    const receivedBefore = before.received;

    const detached = Bun.spawnSync(["sudo", "-n", "umount", "-l", drive.path]);
    expect(detached.exitCode).toBe(0);
    await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      (torrent) => torrent.storageIssue?.kind === "storage-unavailable",
      25_000,
    );
    drive.connect();
    const returned = await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      (torrent) =>
        (torrent.status === "seeding" && torrent.storageIssue === null && torrent.error === null) ||
        (torrent.status === "checking" && torrent.storageIssue?.kind === "storage-unavailable"),
      25_000,
    );
    expect(returned).toMatchObject({ error: null, status: "seeding", storageIssue: null });
    expect(returned.received).toBe(receivedBefore);
    expect(await Bun.file(path).bytes()).toEqual(bytesBefore);
    expect(bytesBefore).toEqual(new Uint8Array(source.bytes));
  },
  45_000,
);

test("Remove with files during Verify files answers quickly and spares a neighbouring file", async () => {
  await using source = await peer(length, "Removed.mkv");
  await using app = await application({ entry: slowEntry });
  const { client } = await app.start();
  await complete(client, source);
  await markAll(app.directory, source.id);
  const neighbour = join(app.downloadPath, "Neighbour.txt");
  await Bun.write(neighbour, "Someone else's file");
  const path = join(app.downloadPath, source.filename);

  const verifying = outcome(client.torrents({ id: source.id }).verify.post());
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "checking",
    5000,
  );
  await Bun.sleep(200);
  const removedAt = Date.now();
  success(await client.torrents({ id: source.id }).delete({ deleteFiles: true }));
  expect(Date.now() - removedAt).toBeLessThan(2000);
  expect((await verifying)?.status).toBe(409);
  expect(await Bun.file(path).exists()).toBe(false);
  expect(await Bun.file(neighbour).text()).toBe("Someone else's file");
}, 30_000);

test("Verify files gets its answer after the server idle timeout", async () => {
  await using source = await peer(length, "Long verify.mkv");
  await using app = await application({ entry: slowEntry });
  const { client } = await app.start();
  await complete(client, source);
  const startedAt = Date.now();
  success(await client.torrents({ id: source.id }).verify.post());
  expect(Date.now() - startedAt).toBeGreaterThan(2000);
}, 30_000);

test("Locate gets its answer after the server idle timeout", async () => {
  await using source = await peer(length, "Long locate.mkv");
  await using app = await application({ entry: slowEntry });
  const { client } = await app.start();
  await complete(client, source);
  const startedAt = Date.now();
  success(await client.torrents({ id: source.id }).locate.post({ downloadPath: app.downloadPath }));
  expect(Date.now() - startedAt).toBeGreaterThan(2000);
}, 30_000);
