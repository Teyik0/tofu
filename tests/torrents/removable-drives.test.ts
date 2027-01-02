import { expect, test } from "bun:test";
import { rename, rm, stat, truncate, utimes } from "node:fs/promises";
import { join } from "node:path";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored, storedTorrent } from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { fatFileSystems, smallVolume } from "../helpers/small-volume";
import { damageFile } from "../helpers/storage";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];
type Source = Awaited<ReturnType<typeof peer>>;

const finishedLength = 256 * 1024;
const unfinishedLength = 2 * 1024 * 1024;
const healthy = { error: null, status: "seeding", storageIssue: null };

async function settled(client: Client, id: string) {
  return await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ error, status, storageIssue }) =>
      error !== null || storageIssue !== null || status === "seeding",
    30_000,
  );
}

async function add(client: Client, source: Source) {
  success(await client.torrents.post({ paused: false, source: source.magnet }));
}

async function useFolder(client: Client, downloadPath: string) {
  success(await client.destinations({ id: "default" }).put({ downloadPath, name: "Drive" }));
}

const recordsOf = (directory: string, id: string) =>
  (JSON.parse(storedTorrent(directory, id).value) as StoredEntry).storageFiles ?? [];

async function finish(client: Client, sources: Source[]) {
  for (const source of sources) {
    // biome-ignore lint/performance/noAwaitInLoops: Each download uses the whole connection.
    await add(client, source);
    expect(await settled(client, source.id)).toMatchObject(healthy);
  }
}

async function begin(client: Client, directory: string, sources: Source[]) {
  success(await client.settings.patch({ downloadLimit: sources.length * 64 * 1024 }));
  for (const source of sources) {
    // biome-ignore lint/performance/noAwaitInLoops: The torrents are added in one order.
    await add(client, source);
  }
  await waitFor(
    () => sources.map(({ id }) => recordsOf(directory, id)),
    (records) => records.every((files) => files.length > 0),
    30_000,
  );
}

test.each(
  fatFileSystems.flatMap((fileSystem) => [
    { fileSystem, older: false, record: "this version" },
    { fileSystem, older: true, record: "an earlier version" },
  ]),
)(
  "torrents recorded by $record continue when their $fileSystem drive returns",
  async ({ fileSystem, older }) => {
    await using finished = await peer(finishedLength, "Finished.mkv");
    await using unfinished = await peer(unfinishedLength, "Unfinished.mkv");
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    let server = await app.start();
    await useFolder(server.client, join(drive.path, "library"));
    await finish(server.client, [finished]);
    const continued = older ? [finished] : [finished, unfinished];
    if (!older) {
      await begin(server.client, app.directory, [unfinished]);
    }
    await server.stop();
    if (older) {
      changeStored(app.directory, finished.id, (entry) => {
        for (const file of entry.storageFiles ?? []) {
          file.birthtimeMs = undefined;
        }
      });
    }
    const other = join(drive.path, "library", "Other.txt");
    await Bun.write(other, "Someone else's file");
    await rename(other, `${other}.renamed`);
    await drive.disconnect();
    drive.connect();

    server = await app.start();
    success(await server.client.settings.patch({ downloadLimit: 0 }));
    for (const { id } of continued) {
      // biome-ignore lint/performance/noAwaitInLoops: The torrents are awaited one after the other.
      expect(await settled(server.client, id)).toMatchObject(healthy);
    }
    await server.stop();
    expect(recordsOf(app.directory, finished.id)).toMatchObject([
      { birthtimeMs: expect.any(Number), complete: true },
    ]);
  },
  90_000,
);

test.each(fatFileSystems.map((fileSystem) => ({ fileSystem })))(
  "a file downloaded over several seconds to a $fileSystem drive keeps its torrent seeding until it is edited",
  async ({ fileSystem }) => {
    await using source = await peer(4 * finishedLength, "Slow.mkv");
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    const { client } = await app.start();
    const downloadPath = join(drive.path, "library");
    await useFolder(client, downloadPath);
    success(await client.settings.patch({ downloadLimit: finishedLength }));
    await finish(client, [source]);
    await Bun.sleep(25_000);
    expect(success(await client.torrents({ id: source.id }).get())).toMatchObject(healthy);
    await damageFile(join(downloadPath, source.filename), 1);
    const edited = await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      ({ storageIssue }) => storageIssue !== null,
      40_000,
    );
    expect(edited.storageIssue?.kind).toBe("modified-files");
  },
  120_000,
);

test.each(fatFileSystems.map((fileSystem) => ({ fileSystem })))(
  "a pack on a $fileSystem drive downloads to the end when its first file is dated later",
  async ({ fileSystem }) => {
    await using seed = await application();
    const source = await seededSeason(seed, {
      "Episode 1.mkv": Buffer.alloc(6 * finishedLength, 1),
      "Episode 2.mkv": Buffer.alloc(18 * finishedLength, 2),
    });
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    const { client } = await app.start();
    await useFolder(client, join(drive.path, "library"));
    success(await client.settings.patch({ downloadLimit: finishedLength }));
    success(await client.torrents.file.post({ file: source.file, paused: "false" }));
    await source.connect(client);
    expect(
      await waitFor(
        async () => success(await client.torrents({ id: source.id }).get()),
        ({ error, status }) => error !== null || status === "seeding",
        60_000,
      ),
    ).toMatchObject(healthy);
  },
  120_000,
);

test.each(
  fatFileSystems.flatMap((fileSystem) => [
    { count: 64, ending: "Pause", fileSystem },
    { count: 64, ending: "a restart", fileSystem },
    { count: 100, ending: "Pause", fileSystem },
    { count: 100, ending: "a restart", fileSystem },
  ]),
)(
  "a pack of $count files on a $fileSystem drive downloads to the end after $ending halfway",
  async ({ count, ending, fileSystem }) => {
    await using seed = await application();
    const source = await seededSeason(
      seed,
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [
          `Episode ${index + 1}.mkv`,
          Buffer.alloc(finishedLength / 2, index + 1),
        ]),
      ),
    );
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    let server = await app.start();
    const torrent = async () => success(await server.client.torrents({ id: source.id }).get());
    await useFolder(server.client, join(drive.path, "library"));
    success(await server.client.settings.patch({ downloadLimit: finishedLength }));
    success(await server.client.torrents.file.post({ file: source.file, paused: "false" }));
    await source.connect(server.client);
    const half = await waitFor(
      torrent,
      ({ error, progress }) => error !== null || (progress ?? 0) > 0.7,
      90_000,
    );
    expect(half).toMatchObject({ error: null, storageIssue: null });
    if (ending === "Pause") {
      success(await server.client.torrents({ id: source.id }).pause.post());
      await Bun.sleep(12_000);
      success(await server.client.torrents({ id: source.id }).resume.post());
    } else {
      await server.stop();
      server = await app.start();
    }
    await source.connect(server.client);
    const ended = await waitFor(
      torrent,
      ({ error, status }) => error !== null || status === "seeding",
      90_000,
    );
    expect(ended).toMatchObject(healthy);
  },
  240_000,
);

test.each(
  fatFileSystems.flatMap((fileSystem) => [
    { ending: "Pause", fileSystem },
    { ending: "a restart", fileSystem },
  ]),
)(
  "a pack on a $fileSystem drive continues after $ending right after its first file finished",
  async ({ ending, fileSystem }) => {
    await using seed = await application();
    const source = await seededSeason(seed, {
      "Episode 1.mkv": Buffer.alloc(6 * finishedLength, 1),
      "Episode 2.mkv": Buffer.alloc(18 * finishedLength, 2),
    });
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    let server = await app.start();
    const torrent = () => server.client.torrents({ id: source.id });
    await useFolder(server.client, join(drive.path, "library"));
    success(await server.client.settings.patch({ downloadLimit: finishedLength }));
    success(await server.client.torrents.file.post({ file: source.file, paused: "false" }));
    await source.connect(server.client);
    await waitFor(
      async () => success(await torrent().get()),
      ({ files }) => files.some(({ progress }) => progress === 1),
      60_000,
    );
    if (ending === "Pause") {
      success(await torrent().pause.post());
    } else {
      await server.stop();
    }
    expect(recordsOf(app.directory, source.id)).toMatchObject([{ complete: true }]);
    await Bun.sleep(20_000);
    if (ending === "Pause") {
      success(await torrent().resume.post());
    } else {
      server = await app.start();
    }
    success(await server.client.settings.patch({ downloadLimit: 0 }));
    await source.connect(server.client);
    expect(await settled(server.client, source.id)).toMatchObject(healthy);
  },
  120_000,
);

test.each(fatFileSystems.map((fileSystem) => ({ fileSystem })))(
  "a paused download continues when its $fileSystem drive was unplugged and returns",
  async ({ fileSystem }) => {
    await using source = await peer(unfinishedLength, "Paused.mkv");
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    const { client } = await app.start();
    await useFolder(client, join(drive.path, "library"));
    await begin(client, app.directory, [source]);
    success(await client.torrents({ id: source.id }).pause.post());
    await drive.disconnect();
    drive.connect();
    success(await client.settings.patch({ downloadLimit: 0 }));
    success(await client.torrents({ id: source.id }).resume.post());
    expect(await settled(client, source.id)).toMatchObject(healthy);
  },
  90_000,
);

test.each(fatFileSystems.map((fileSystem) => ({ fileSystem })))(
  "files replaced or truncated on a $fileSystem drive stop their torrents",
  async ({ fileSystem }) => {
    await using finishedDate = await peer(finishedLength, "Finished, another date.mkv");
    await using finishedLarger = await peer(finishedLength, "Finished, larger file.mkv");
    await using finishedSame = await peer(finishedLength, "Finished, same size and date.mkv");
    await using finishedCut = await peer(finishedLength, "Finished, truncated.mkv");
    await using unfinishedLarger = await peer(unfinishedLength, "Unfinished, larger file.mkv");
    await using unfinishedCut = await peer(unfinishedLength, "Unfinished, truncated.mkv");
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    let server = await app.start();
    const folder = join(drive.path, "library");
    await useFolder(server.client, folder);
    const finished = [finishedDate, finishedLarger, finishedSame, finishedCut];
    const unfinished = [unfinishedLarger, unfinishedCut];
    await finish(server.client, finished);
    await begin(server.client, app.directory, unfinished);
    await server.stop();

    const pathOf = ({ filename }: Source) => join(folder, filename);
    async function replace(source: Source, length: number, date?: Date) {
      const other = `${pathOf(source)}.other`;
      await Bun.write(other, Buffer.alloc(length, 7));
      if (date) {
        await utimes(other, date, date);
      }
      await rename(other, pathOf(source));
    }
    await replace(finishedDate, finishedLength);
    await replace(finishedLarger, finishedLength + 1000);
    await replace(finishedSame, finishedLength, (await stat(pathOf(finishedSame))).mtime);
    await replace(unfinishedLarger, unfinishedLength);
    await truncate(pathOf(finishedCut), 1000);
    await truncate(pathOf(unfinishedCut), 1000);
    const sources = [...finished, ...unfinished];
    const contents = async () =>
      await Promise.all(
        sources.map(async (source) => Bun.hash(await Bun.file(pathOf(source)).bytes())),
      );
    const before = await contents();
    await drive.disconnect();
    drive.connect();

    server = await app.start();
    const { client } = server;
    const stopped = await Promise.all(
      sources.map(async ({ filename, id }) => {
        const { storageIssue } = await settled(client, id);
        return [filename, storageIssue?.kind];
      }),
    );
    const renamedFolder = fileSystem === "exFAT" && process.platform === "linux";
    const kind = renamedFolder ? "storage-unavailable" : "modified-files";
    expect(stopped).toEqual(sources.map(({ filename }) => [filename, kind]));
    await server.stop();
    expect(await contents()).toEqual(before);
  },
  120_000,
);

test
  .skipIf(process.platform !== "linux")
  .each(fatFileSystems.map((fileSystem) => ({ fileSystem })))(
  "a larger file that got the number of an unfinished one on a $fileSystem drive stops its torrent",
  async ({ fileSystem }) => {
    await using source = await peer(unfinishedLength, "Unfinished.mkv");
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    let server = await app.start();
    const folder = join(drive.path, "library");
    await useFolder(server.client, folder);
    await begin(server.client, app.directory, [source]);
    await server.stop();
    const path = join(folder, source.filename);
    await rm(path);
    const other = Buffer.alloc(unfinishedLength, 7);
    await Bun.write(path, other);
    await drive.disconnect();
    drive.connect();
    const { ino } = await stat(path);
    changeStored(app.directory, source.id, (entry) => {
      for (const file of entry.storageFiles ?? []) {
        file.ino = ino;
      }
    });

    server = await app.start();
    expect(await settled(server.client, source.id)).toMatchObject({
      storageIssue: { kind: "modified-files" },
    });
    await server.stop();
    expect(Bun.hash(await Bun.file(path).bytes())).toBe(Bun.hash(other));
  },
  90_000,
);

test.skipIf(process.platform !== "linux" || !fatFileSystems.includes("exFAT"))(
  "Locate and Repair bring back a file that was replaced on an exFAT drive",
  async () => {
    await using source = await peer(finishedLength, "Replaced.mkv");
    await using drive = await smallVolume({ fileSystem: "exFAT", hardLinks: false });
    await using app = await application();
    let server = await app.start();
    const folder = join(drive.path, "library");
    await useFolder(server.client, folder);
    await finish(server.client, [source]);
    await server.stop();
    const path = join(folder, source.filename);
    await Bun.write(`${path}.other`, Buffer.alloc(finishedLength, 7));
    await rename(`${path}.other`, path);
    await drive.disconnect();
    drive.connect();

    server = await app.start();
    const torrent = server.client.torrents({ id: source.id });
    expect(await settled(server.client, source.id)).toMatchObject({
      storageIssue: { kind: "storage-unavailable" },
    });
    expect((await torrent.verify.post()).status).toBe(409);
    expect((await torrent.repair.post()).status).toBe(409);
    success(await torrent.locate.post({ downloadPath: folder }));
    expect(success(await torrent.get())).toMatchObject({
      storageIssue: { kind: "modified-files" },
    });
    success(await torrent.repair.post());
    success(await torrent.resume.post());
    expect(await settled(server.client, source.id)).toMatchObject(healthy);
    expect(Bun.hash(await Bun.file(path).bytes())).toBe(Bun.hash(source.bytes));
  },
  90_000,
);

test("another file with the same size and date on the computer's own drive stops its torrent", async () => {
  await using source = await peer(undefined, "Replaced.mkv");
  await using app = await application();
  let server = await app.start();
  await finish(server.client, [source]);
  await server.stop();
  const path = join(app.downloadPath, source.filename);
  const { mtime } = await stat(path);
  await Bun.write(`${path}.other`, Buffer.alloc(source.bytes.length, 7));
  await utimes(`${path}.other`, mtime, mtime);
  await rename(`${path}.other`, path);
  server = await app.start();
  expect(await settled(server.client, source.id)).toMatchObject({
    storageIssue: { kind: "modified-files" },
  });
});

test.each(
  fatFileSystems.flatMap((fileSystem) => [
    { fileSystem, outcome: "can be ticked", replaced: false },
    { fileSystem, outcome: "stays as it is when it was replaced", replaced: true },
  ]),
)(
  "an unticked file on a returned $fileSystem drive $outcome",
  async ({ fileSystem, replaced }) => {
    await using seed = await application();
    const episodes = {
      "Episode 1.mkv": Buffer.alloc(finishedLength, 1),
      "Episode 2.mkv": Buffer.alloc(finishedLength, 2),
    };
    const source = await seededSeason(seed, episodes);
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    let server = await app.start();
    await useFolder(server.client, join(drive.path, "library"));
    success(await server.client.torrents.file.post({ file: source.file, paused: "false" }));
    await source.connect(server.client);
    expect(await settled(server.client, source.id)).toMatchObject(healthy);
    await waitFor(
      () => recordsOf(app.directory, source.id),
      (records) => records.length === 2 && records.every(({ complete }) => complete),
      30_000,
    );
    const second = () => server.client.torrents({ id: source.id }).files({ index: "1" });
    const torrent = async () => success(await server.client.torrents({ id: source.id }).get());
    for (const priority of ["skip", "normal", "skip"] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: Each change follows the previous one.
      await Bun.sleep(4000);
      success(await second().put({ priority }));
      await Bun.sleep(12_000);
      expect(await torrent()).toMatchObject(healthy);
    }
    await server.stop();
    const path = join(drive.path, "library", "Season", "Episode 2.mkv");
    const foreign = Buffer.alloc(finishedLength, 9);
    if (replaced) {
      await rm(path);
      await Bun.sleep(3000);
      await Bun.write(path, foreign);
    }
    await drive.disconnect();
    drive.connect();

    server = await app.start();
    expect(await settled(server.client, source.id)).toMatchObject(healthy);
    expect((await second().put({ priority: "normal" })).status).toBe(replaced ? 409 : 200);
    const kept = replaced ? foreign : episodes["Episode 2.mkv"];
    expect(kept.equals(await Bun.file(path).bytes())).toBe(true);
    await Bun.sleep(12_000);
    expect(await torrent()).toMatchObject(healthy);
    await damageFile(join(drive.path, "library", "Season", "Episode 1.mkv"), 1);
    const edited = await waitFor(torrent, ({ storageIssue }) => storageIssue !== null, 40_000);
    expect(edited.storageIssue?.kind).toBe("modified-files");
  },
  240_000,
);

test.each(fatFileSystems.map((fileSystem) => ({ fileSystem })))(
  "a file of an unfinished pack on a $fileSystem drive can be unticked and ticked after a restart without new data",
  async ({ fileSystem }) => {
    await using seed = await application();
    const source = await seededSeason(seed, {
      "Episode 1.mkv": Buffer.alloc(finishedLength, 1),
      "Episode 2.mkv": Buffer.alloc(finishedLength, 2),
      "Episode 3.mkv": Buffer.alloc(24 * finishedLength, 3),
    });
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    let server = await app.start();
    const torrent = async () => success(await server.client.torrents({ id: source.id }).get());
    await useFolder(server.client, join(drive.path, "library"));
    success(await server.client.settings.patch({ downloadLimit: 4 * finishedLength }));
    success(await server.client.torrents.file.post({ file: source.file, paused: "false" }));
    await source.connect(server.client);
    await waitFor(
      torrent,
      ({ files }) => files[0]?.progress === 1 && files[1]?.progress === 1,
      60_000,
    );
    await source.disconnect();
    await waitFor(
      () => recordsOf(app.directory, source.id).filter(({ complete }) => complete),
      (records) => records.length === 2,
      30_000,
    );
    await server.stop();
    server = await app.start();
    const { received } = await torrent();
    for (const priority of ["skip", "normal", "skip", "normal"] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: Each change follows the previous one.
      await Bun.sleep(4000);
      const first = server.client.torrents({ id: source.id }).files({ index: "0" });
      success(await first.put({ priority }));
      await Bun.sleep(12_000);
      expect(await torrent()).toMatchObject({ error: null, received, storageIssue: null });
    }
    await server.stop();
    server = await app.start();
    await Bun.sleep(12_000);
    expect(await torrent()).toMatchObject({ error: null, received, storageIssue: null });
  },
  240_000,
);
