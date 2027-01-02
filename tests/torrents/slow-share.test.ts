import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rename, rm, utimes } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { damageFile, damageSilently, settledRecords, verifiedRecords } from "../helpers/storage";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];
type Source = Awaited<ReturnType<typeof peer>>;

const length = 65_536;
const entry = "tests/helpers/servers/share-dates-server.ts";

async function seeds(client: Client, { id }: { id: string }) {
  await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ status }) => status === "seeding",
  );
}

async function finishes(client: Client, source: Source) {
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await seeds(client, source);
}

async function recorded(directory: string, id: string) {
  await waitFor(
    () => Promise.resolve(verifiedRecords(directory, id)),
    (files) => files.length > 0 && files.every(Boolean),
    30_000,
  );
}

async function redate(path: string) {
  const later = new Date(Date.now() + 5000);
  await utimes(path, later, later);
}

async function answersIn(limit: number, answers: () => Promise<unknown>) {
  const startedAt = Date.now();
  await answers();
  expect(Date.now() - startedAt).toBeLessThan(limit);
}

test("Pause and Resume do not wait for the last flush, which never vouches for later bytes", async () => {
  await using changed = await peer(length, "Changed.mkv");
  await using kept = await peer(length, "Kept.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  await finishes(client, kept);
  await finishes(client, changed);
  await answersIn(4000, async () => {
    success(await client.torrents({ id: changed.id }).pause.post());
    success(await client.torrents({ id: kept.id }).pause.post());
    success(await client.torrents({ id: kept.id }).resume.post());
  });
  await damageFile(join(app.downloadPath, changed.filename), 1);
  await seeds(client, kept);
  await Bun.sleep(7000);
  success(await client.torrents({ id: changed.id }).resume.post());
  const checked = await waitFor(
    async () => success(await client.torrents({ id: changed.id }).get()),
    ({ error }) => error !== null,
  );
  expect(checked.status).not.toBe("seeding");
  await seeds(client, kept);
}, 60_000);

test("a move waits for the last flush and leaves out a torrent removed meanwhile", async () => {
  await using source = await peer(length, "Film.mkv");
  await using removed = await peer(length, "Removed.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  await finishes(client, removed);
  await finishes(client, source);
  const startedAt = Date.now();
  const downloadPath = join(app.directory, "moved");
  const moving = Promise.all([
    client.destinations({ id: "default" }).put({ downloadPath, moveFiles: true, name: "Moved" }),
  ]);
  await Bun.sleep(500);
  success(await client.torrents({ id: removed.id }).delete({ deleteFiles: false }));
  const [moved] = await moving;
  success(moved);
  expect(Date.now() - startedAt).toBeGreaterThan(3000);
  await seeds(client, source);
  const bytes = await Bun.file(join(downloadPath, source.filename)).bytes();
  expect(source.bytes.equals(bytes)).toBe(true);
  expect(existsSync(join(app.downloadPath, source.filename))).toBe(false);
  expect(existsSync(join(downloadPath, removed.filename))).toBe(false);
  expect(existsSync(join(app.downloadPath, removed.filename))).toBe(true);
}, 60_000);

test("a flush that never ends blocks neither Pause, Remove with data nor quitting", async () => {
  await using removed = await peer(length, "Stuck 1.mkv");
  await using kept = await peer(length, "Stuck 2.mkv");
  await using app = await application({ entry });
  const { client, stop } = await app.start();
  await finishes(client, removed);
  await finishes(client, kept);
  const moving = Promise.allSettled([
    client.destinations({ id: "default" }).put({
      downloadPath: join(app.directory, "moved"),
      moveFiles: true,
      name: "Moved",
    }),
  ]);
  await Bun.sleep(500);
  await answersIn(4000, async () => {
    success(await client.torrents({ id: kept.id }).pause.post());
    success(await client.torrents({ id: removed.id }).delete({ deleteFiles: true }));
  });
  expect(existsSync(join(app.downloadPath, removed.filename))).toBe(false);
  expect(existsSync(join(app.downloadPath, kept.filename))).toBe(true);
  await stop();
  await moving;
}, 60_000);

test("a date that the server sets after a Pause costs one full read, and never hides a change", async () => {
  await using changed = await peer(length, "Changed.mkv");
  await using kept = await peer(length, "Kept.mkv");
  await using app = await application({ entry });
  let server = await app.start();
  await finishes(server.client, changed);
  await finishes(server.client, kept);
  for (const { filename, id } of [changed, kept]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is paused once it is recorded.
    await settledRecords(app.directory, id);
    success(await server.client.torrents({ id }).pause.post());
    await redate(join(app.downloadPath, filename));
  }
  await damageFile(join(app.downloadPath, changed.filename), 1);
  success(await server.client.torrents({ id: kept.id }).resume.post());
  success(await server.client.torrents({ id: changed.id }).resume.post());
  await seeds(server.client, kept);
  const stopped = await waitFor(
    async () => success(await server.client.torrents({ id: changed.id }).get()),
    ({ error }) => error !== null,
  );
  expect(stopped.status).not.toBe("seeding");
  await recorded(app.directory, kept.id);
  success(await server.client.torrents({ id: kept.id }).pause.post());
  success(await server.client.torrents({ id: kept.id }).resume.post());
  await seeds(server.client, kept);
  expect(verifiedRecords(app.directory, kept.id)).toEqual([true]);
  await server.stop();
  await damageSilently(app.directory, kept.id, {
    path: join(app.downloadPath, kept.filename),
    position: 1,
  });
  server = await app.start();
  await seeds(server.client, kept);
}, 90_000);

test("a date that the server sets just after a Resume does not stop the torrent, a later one does", async () => {
  await using source = await peer(length, "Film.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  const torrent = client.torrents({ id: source.id });
  await finishes(client, source);
  await settledRecords(app.directory, source.id);
  success(await torrent.pause.post());
  success(await torrent.resume.post());
  await recorded(app.directory, source.id);
  success(await torrent.pause.post());
  success(await torrent.resume.post());
  await Bun.sleep(1000);
  await redate(join(app.downloadPath, source.filename));
  await Bun.sleep(22_000);
  expect(success(await torrent.get())).toMatchObject({ status: "seeding", storageIssue: null });
  await redate(join(app.downloadPath, source.filename));
  const stopped = await waitFor(
    async () => success(await torrent.get()),
    ({ storageIssue }) => storageIssue !== null,
    30_000,
  );
  expect(stopped.storageIssue?.kind).toBe("modified-files");
}, 90_000);

test("a date that the server sets just after the end stops nothing, and never vouches for a change", async () => {
  await using changed = await peer(16 * length, "Changed.mkv");
  await using kept = await peer(16 * length, "Kept.mkv");
  await using app = await application({ entry });
  let server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: length }));
  const state = async (id: string) => success(await server.client.torrents({ id }).get());
  for (const { filename, id, magnet } of [changed, kept]) {
    const path = join(app.downloadPath, filename);
    // biome-ignore lint/performance/noAwaitInLoops: Each file gets its late date right after its record.
    success(await server.client.torrents.post({ paused: false, source: magnet }));
    await waitFor(
      () => state(id),
      ({ status }) => status === "seeding",
      40_000,
    );
    await settledRecords(app.directory, id);
    await (id === changed.id ? damageFile(path, 1) : Promise.resolve());
    await redate(path);
  }
  await Bun.sleep(20_000);
  for (const { id } of [changed, kept]) {
    // biome-ignore lint/performance/noAwaitInLoops: Two small reads.
    expect(await state(id)).toMatchObject({ status: "seeding", storageIssue: null });
    expect(verifiedRecords(app.directory, id)).toEqual([false]);
  }
  await server.stop();
  const interrupted = await app.start();
  await interrupted.stop();
  server = await app.start();
  await seeds(server.client, kept);
  await recorded(app.directory, kept.id);
  const checked = await waitFor(
    () => state(changed.id),
    ({ error, status }) => error !== null || status === "seeding",
  );
  expect(checked.status).not.toBe("seeding");
}, 180_000);

test("a finished file of a pack that changes with a late date is never recorded as verified", async () => {
  await using source = await peer(undefined, "Season", {
    files: { "1.mkv": Buffer.alloc(length, 1), "2.mkv": Buffer.alloc(96 * length, 2) },
  });
  await using app = await application({ entry });
  let server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 2 * length }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  const state = async () => success(await server.client.torrents({ id: source.id }).get());
  const flushes = Bun.file(join(app.directory, "state", "started-flushes"));
  await waitFor(
    async () => ((await flushes.exists()) ? await flushes.text() : ""),
    (paths) => paths.includes("1.mkv"),
    40_000,
  );
  await Bun.sleep(8000);
  const first = join(app.downloadPath, "Season", "1.mkv");
  await damageFile(first, 1);
  await redate(first);
  await Bun.sleep(12_000);
  expect(await state()).toMatchObject({ status: "downloading", storageIssue: null });
  success(await server.client.settings.patch({ downloadLimit: -1 }));
  await seeds(server.client, source);
  await waitFor(
    () => Promise.resolve(verifiedRecords(app.directory, source.id)),
    (files) => files.length === 2,
    30_000,
  );
  await settledRecords(app.directory, source.id);
  expect(verifiedRecords(app.directory, source.id)[0]).toBe(false);
  await server.stop();
  server = await app.start();
  const checked = await waitFor(
    state,
    ({ error, status }) => error !== null || status === "seeding",
  );
  expect(checked.status).not.toBe("seeding");
}, 120_000);

test("a file changed while the end of the download waits for a flush is never recorded as verified", async () => {
  await using source = await peer(undefined, "Season", {
    files: { "1.mkv": Buffer.alloc(length, 1), "2.mkv": Buffer.alloc(48 * length, 2) },
  });
  await using app = await application({ entry });
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 2 * length }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const first = join(app.downloadPath, "Season", "1.mkv");
  const flushes = Bun.file(join(app.directory, "state", "started-flushes"));
  await waitFor(
    async () => ((await flushes.exists()) ? await flushes.text() : ""),
    (paths) => paths.includes("1.mkv"),
    30_000,
  );
  success(await client.settings.patch({ downloadLimit: -1 }));
  await seeds(client, source);
  success(await client.torrents({ id: source.id }).pause.post());
  await damageFile(first, 1);
  await redate(first);
  await Bun.sleep(20_000);
  const [verified] = await waitFor(
    () => Promise.resolve(verifiedRecords(app.directory, source.id)),
    ({ length: files }) => files > 0,
    40_000,
  );
  expect(verified).toBe(false);
  success(await client.torrents({ id: source.id }).resume.post());
  const checked = await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    ({ error, status }) => error !== null || status === "seeding",
  );
  expect(checked.status).not.toBe("seeding");
}, 120_000);

test("a file edited on a normal disk during the last flush is never recorded as verified", async () => {
  await using source = await peer(length, "Film.mkv");
  await using app = await application({ entry });
  let server = await app.start();
  const downloadPath = join(app.directory, "NormalDisk");
  success(
    await server.client.destinations({ id: "default" }).put({ downloadPath, name: "NormalDisk" }),
  );
  await finishes(server.client, source);
  const flushes = Bun.file(join(app.directory, "state", "started-flushes"));
  await waitFor(
    async () => ((await flushes.exists()) ? await flushes.text() : ""),
    (paths) => paths.includes(source.filename),
  );
  await Bun.sleep(500);
  const path = join(downloadPath, source.filename);
  await damageFile(path, 1);
  await redate(path);
  const records = await waitFor(
    () => Promise.resolve(verifiedRecords(app.directory, source.id)),
    ({ length: recordedCount }) => recordedCount > 0,
    40_000,
  );
  expect(records).toEqual([false]);
  await server.stop();
  server = await app.start();
  const checked = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ error, status }) => error !== null || status === "seeding",
  );
  expect(checked.status).not.toBe("seeding");
}, 90_000);

test.each(
  ["a download", "a restart", "Retry storage"].filter(
    (moment) => process.platform !== "win32" || moment !== "Retry storage",
  ),
)(
  "a file edited while the share can still date it is found at the next start, after %s",
  async (moment) => {
    await using source = await peer(length, "Film.mkv");
    await using app = await application({ entry });
    let server = await app.start();
    const state = async () => success(await server.client.torrents({ id: source.id }).get());
    const path = join(app.downloadPath, source.filename);
    await finishes(server.client, source);
    if (moment === "a download") {
      const flushes = Bun.file(join(app.directory, "state", "ended-flushes"));
      await waitFor(
        async () => ((await flushes.exists()) ? await flushes.text() : ""),
        (paths) => paths.includes(source.filename),
      );
    } else {
      await settledRecords(app.directory, source.id);
    }
    if (moment === "a restart") {
      await server.stop();
      server = await app.start();
    }
    if (moment === "Retry storage") {
      const away = join(app.directory, "away");
      await rename(app.downloadPath, away);
      await waitFor(state, ({ storageIssue }) => storageIssue !== null, 40_000);
      await rename(away, app.downloadPath);
      success(await server.client.torrents({ id: source.id }).repair.post());
    }
    await seeds(server.client, source);
    await damageFile(path, 1);
    await redate(path);
    await Bun.sleep(20_000);
    const trusted = verifiedRecords(app.directory, source.id)[0] === true;
    expect(trusted && (await state()).storageIssue === null).toBe(false);
    await server.stop();
    server = await app.start();
    const checked = await waitFor(
      state,
      ({ error, status }) => error !== null || status === "seeding",
    );
    expect(checked.status).not.toBe("seeding");
  },
  120_000,
);

test("a torrent removed during the last flush finds its kept files when it is added again", async () => {
  await using changed = await peer(length, "Changed.mkv");
  await using kept = await peer(length, "Kept.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  const downloadPath = join(app.directory, "NormalDisk");
  success(await client.destinations({ id: "default" }).put({ downloadPath, name: "NormalDisk" }));
  for (const source of [changed, kept]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is removed as soon as it is complete.
    await finishes(client, source);
    await answersIn(4000, async () =>
      success(await client.torrents({ id: source.id }).delete({ deleteFiles: false })),
    );
  }
  const edited = join(downloadPath, changed.filename);
  await damageFile(edited, 1);
  await redate(edited);
  const before = await Bun.file(edited).bytes();
  await finishes(client, kept);
  success(await client.torrents.post({ paused: false, source: changed.magnet }));
  const refused = await waitFor(
    async () => success(await client.torrents({ id: changed.id }).get()),
    ({ error, status }) => error !== null || status === "seeding",
  );
  expect(refused.error).toContain("A file already exists");
  expect(await Bun.file(edited).bytes()).toEqual(before);
}, 60_000);

test("a file replaced during the last flush is not renamed", async () => {
  await using source = await peer(length, "Film.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  await finishes(client, source);
  success(await client.torrents({ id: source.id }).pause.post());
  const other = join(app.directory, "other.mkv");
  await Bun.write(other, Buffer.alloc(length, 0x43));
  await rm(join(app.downloadPath, source.filename));
  await rename(other, join(app.downloadPath, source.filename));
  const renamed = await client
    .torrents({ id: source.id })
    .rename.post({ name: "Renamed.mkv", path: source.filename });
  expect(renamed.status).toBe(409);
  expect(existsSync(join(app.downloadPath, "Renamed.mkv"))).toBe(false);
  const { storageIssue } = success(await client.torrents({ id: source.id }).get());
  expect(storageIssue?.kind).toBe("modified-files");
}, 60_000);

test("a file deleted during the last flush is reported as missing", async () => {
  await using seed = await application();
  const season = await seededSeason(seed, {
    "1.mkv": Buffer.alloc(length + 1000, 1),
    "2.nfo": Buffer.alloc(2000, 2),
  });
  await using app = await application({ entry });
  const { client } = await app.start();
  const torrent = client.torrents({ id: season.id });
  success(await client.torrents.file.post({ file: season.file, paused: "true" }));
  success(
    await waitFor(
      async () => await torrent.files({ index: "1" }).put({ priority: "skip" }),
      ({ status }) => status !== 409,
    ),
  );
  success(await torrent.resume.post());
  await season.connect(client);
  await seeds(client, season);
  const folder = join(app.downloadPath, "Season");
  expect(existsSync(join(folder, `.zigtorrent-${season.id}.parts`))).toBe(true);
  await rm(join(folder, "1.mkv"));
  const missing = await waitFor(
    async () => success(await torrent.get()),
    ({ storageIssue }) => storageIssue !== null,
    40_000,
  );
  expect(missing.storageIssue?.kind).toBe("missing-files");
}, 90_000);

test("Remove with files accepts a date that the server sets after a Pause, not one of an hour later", async () => {
  await using changed = await peer(length, "Changed.mkv");
  await using kept = await peer(length, "Kept.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  await finishes(client, changed);
  await finishes(client, kept);
  await settledRecords(app.directory, changed.id);
  await settledRecords(app.directory, kept.id);
  success(await client.torrents({ id: changed.id }).pause.post());
  success(await client.torrents({ id: kept.id }).pause.post());
  await redate(join(app.downloadPath, kept.filename));
  success(await client.torrents({ id: kept.id }).delete({ deleteFiles: true }));
  expect(existsSync(join(app.downloadPath, kept.filename))).toBe(false);
  const later = new Date(Date.now() + 3_600_000);
  await utimes(join(app.downloadPath, changed.filename), later, later);
  const refused = await client.torrents({ id: changed.id }).delete({ deleteFiles: true });
  expect(refused.status).toBe(409);
  expect(existsSync(join(app.downloadPath, changed.filename))).toBe(true);
}, 60_000);

test("a file of an older download that is edited on a share during Verify is not deleted", async () => {
  await using source = await peer(length, "Film.mkv");
  await using app = await application({ entry: "tests/helpers/servers/edited-share-server.ts" });
  const { client } = await app.start();
  await finishes(client, source);
  await settledRecords(app.directory, source.id);
  const torrent = client.torrents({ id: source.id });
  success(await torrent.pause.post());
  const path = join(app.downloadPath, source.filename);
  const earlier = new Date(Date.now() - 3_600_000);
  await utimes(path, earlier, earlier);
  success(await torrent.verify.post());
  const marker = join(app.directory, "state", "edited-file");
  await Bun.write(marker, path);
  success(await torrent.verify.post());
  expect(existsSync(marker)).toBe(false);
  expect((await torrent.delete({ deleteFiles: true })).status).toBe(409);
  expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(length));
}, 60_000);
