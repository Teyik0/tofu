import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { application, availablePort } from "../helpers/app";
import { success } from "../helpers/assert";
import { pairPhone } from "../helpers/paired-phone";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { breakDisk, cutPowerAt, defaultDurability, loseUnsyncedSaves } from "../helpers/power-cut";
import { damageSilently, verifiedRecords } from "../helpers/storage";
import { torrentFile } from "../helpers/torrent-files";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const entry = "tests/helpers/servers/power-cut-server.ts";

async function downloaded(app: Application, source: Peer) {
  const server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
  );
  await server.stop();
}

const remove = ({ client }: Server, { id }: Peer) =>
  client
    .torrents({ id })
    .delete({ deleteFiles: true }, { headers: { "idempotency-key": "power-cut" } });

test("a deletion cut off at its first file completes at the next start", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  await downloaded(app, source);
  let server = await app.start();
  await cutPowerAt(app.directory, "rm");
  await Promise.allSettled([remove(server, source)]);
  await server.child.exited;
  await loseUnsyncedSaves(app.directory, server);

  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toHaveLength(0);
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(false);
});

test("a deletion touches no file while the disk refuses to save", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  await downloaded(app, source);
  const server = await app.start();
  await breakDisk(app.directory);
  expect((await remove(server, source)).status).toBeGreaterThanOrEqual(400);
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(true);
});

test("the database waits for the disk only where Tofu asks for it", async () => {
  await using app = await application({ entry });
  await app.start();
  expect(await defaultDurability(app.directory)).toEqual({ fullfsync: 0, synchronous: 1 });
});

async function syncedRecords(directory: string, id: string) {
  const probe = await mkdtemp(join(tmpdir(), "tofu-power-probe-"));
  try {
    await Promise.all(
      ["tofu.sqlite", "tofu.sqlite-wal"].map((name) =>
        copyFile(join(directory, "state", "synced", name), join(probe, name)),
      ),
    );
    using db = new Database(join(probe, "tofu.sqlite"));
    const row = db
      .query<{ files: string }, [string]>(
        "SELECT json_extract(value, '$.storageFiles') AS files FROM torrents WHERE id = ?",
      )
      .get(id);
    return JSON.parse(row?.files ?? "[]") as { complete?: boolean }[];
  } catch {
    return [];
  } finally {
    await rm(probe, { force: true, recursive: true });
  }
}

async function unfinished(app: Application, source: Peer) {
  const server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 8 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ downloaded: received, progress }) => (received ?? 0) > 0 && (progress ?? 1) < 1,
    30_000,
  );
  await server.stop();
}

test("a completed deletion with files stays deleted after a power cut", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  await downloaded(app, source);
  let server = await app.start();
  success(await remove(server, source));
  await loseUnsyncedSaves(app.directory, server);
  const path = join(app.downloadPath, source.filename);
  await Bun.write(path, "A new file");
  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toHaveLength(0);
  expect(await Bun.file(path).text()).toBe("A new file");
});

test("a watched torrent file stays added when the power is cut after its deletion", async () => {
  const torrent = await torrentFile("Watched.mkv");
  await using app = await application({ entry });
  let server = await app.start();
  success(
    await server.client.destinations({ id: "default" }).put({
      autoAddTorrentFiles: true,
      deleteTorrentFileAfterAdd: true,
      downloadPath: app.downloadPath,
      name: "Downloads",
    }),
  );
  await server.stop();
  server = await app.start();
  const path = join(app.downloadPath, "Watched.torrent");
  await Bun.write(path, torrent.file);
  await waitFor(
    () => existsSync(path),
    (exists) => !exists,
    30_000,
  );
  await loseUnsyncedSaves(app.directory, server);
  expect(existsSync(path)).toBe(false);
  server = await app.start();
  expect(success(await server.client.state.get()).torrents.map(({ id }) => id)).toContain(
    torrent.id,
  );
}, 60_000);

test("a file finished in the background is complete on disk before a power cut", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: true, source: source.magnet }));
  await server.stop();
  server = await app.start();
  success(await server.client.torrents({ id: source.id }).resume.post({}));
  await waitFor(
    async () => await syncedRecords(app.directory, source.id),
    (files) => files.length > 0 && files.every(({ complete }) => complete === true),
    60_000,
  );
  await loseUnsyncedSaves(app.directory, server);
  const path = join(app.downloadPath, source.filename);
  const original = new Uint8Array(await Bun.file(path).bytes());
  const edited = new Uint8Array(original.length).fill(7);
  await Bun.write(path, edited);
  server = await app.start();
  const changed = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.storageIssue !== null,
    30_000,
  );
  expect(changed.status).not.toBe("seeding");
  expect(changed.storageIssue?.kind).toBe("modified-files");
  expect(new Uint8Array(await Bun.file(path).bytes())).toEqual(edited);
}, 90_000);

test("an unselected file of an unfinished pack stays unselected after a power cut", async () => {
  await using source = await peer(undefined, "Season", {
    files: {
      "Episode 1.mkv": randomBytes(512 * 1024),
      "Episode 2.mkv": randomBytes(512 * 1024),
    },
  });
  await using app = await application({ entry });
  await unfinished(app, source);
  let server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ files }) => files.length === 2,
    30_000,
  );
  success(
    await server.client.torrents({ id: source.id }).files({ index: "1" }).put({ priority: "skip" }),
  );
  await loseUnsyncedSaves(app.directory, server);
  server = await app.start();
  const restored = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ files }) => files.length === 2,
  );
  expect(restored.files[1]?.priority).toBe("skip");
}, 90_000);

test("an unfinished torrent stays paused after a power cut", async () => {
  await using source = await peer(1024 * 1024);
  await using app = await application({ entry });
  await unfinished(app, source);
  let server = await app.start();
  success(await server.client.torrents({ id: source.id }).pause.post({}));
  await loseUnsyncedSaves(app.directory, server);
  server = await app.start();
  expect(success(await server.client.torrents({ id: source.id }).get()).status).toBe("paused");
}, 90_000);

test("an unfinished torrent removed with its files kept stays removed after a power cut", async () => {
  await using source = await peer(1024 * 1024);
  await using app = await application({ entry });
  await unfinished(app, source);
  let server = await app.start();
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: false }));
  await loseUnsyncedSaves(app.directory, server);
  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toHaveLength(0);
}, 90_000);

test("damage found by Verify on an unchanged date and size stays known after a power cut", async () => {
  await using source = await peer(4 * 16_384);
  await using app = await application({ entry });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
    30_000,
  );
  await server.stop();
  expect(verifiedRecords(app.directory, source.id)).toEqual([true]);
  const path = join(app.downloadPath, source.filename);
  await damageSilently(app.directory, source.id, { path, position: 1 });
  server = await app.start();
  const torrent = server.client.torrents({ id: source.id });
  success(await torrent.verify.post());
  expect(success(await torrent.get()).storageIssue?.kind).toBe("modified-files");
  expect(success(await torrent.host.get()).storageIssue).toMatchObject({
    kind: "modified-files",
    paths: [source.filename],
  });
  await loseUnsyncedSaves(app.directory, server);
  server = await app.start();
  const blocked = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (value) => value.storageIssue !== null,
  );
  expect(blocked.status).not.toBe("seeding");
  expect(blocked.storageIssue?.kind).toBe("modified-files");
  expect(
    success(await server.client.torrents({ id: source.id }).host.get()).storageIssue,
  ).toMatchObject({
    kind: "modified-files",
    paths: [source.filename],
  });
}, 90_000);

test("a changed setting holds after a power cut", async () => {
  await using app = await application({ entry });
  let server = await app.start();
  await server.stop();
  server = await app.start();
  success(await server.client.settings.patch({ deleteTorrentFileAfterAdd: true }));
  await loseUnsyncedSaves(app.directory, server);
  server = await app.start();
  expect(success(await server.client.settings.get()).deleteTorrentFileAfterAdd).toBe(true);
});

test("a revoked paired device stays revoked after a power cut", async () => {
  await using app = await application({ entry });
  const port = availablePort();
  let server = await app.start({ port });
  const paired = await pairPhone(
    { client: server.client, url: server.url },
    { canDeleteFiles: false, role: "playback" },
  );
  const { caller } = success(await paired.phone.session.get());
  if (caller.id === null) {
    throw new Error("The paired phone has a device");
  }
  const deviceId = caller.id;
  await server.stop();
  server = await app.start({ port });
  expect((await paired.owner.session.get()).status).toBe(200);
  expect((await paired.phone.session.get()).status).toBe(200);
  success(await paired.owner.access.devices({ id: deviceId }).delete());
  await loseUnsyncedSaves(app.directory, server);
  server = await app.start({ port });
  expect(
    success(await paired.owner.access.devices.get()).some((device) => device.id === deviceId),
  ).toBe(false);
  expect((await paired.phone.session.get()).status).toBe(401);
}, 60_000);
