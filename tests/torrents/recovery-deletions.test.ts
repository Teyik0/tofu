import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import {
  advanceClock,
  controlMoves,
  defaultMove,
  flushedBeforeDeletion,
  interruptedDefaultMove,
  interruptedMove,
  moveServer,
  openDigests,
  settledJournals,
} from "../helpers/interrupted-move";
import { journalStatuses, receiptUpdates } from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { hardLinklessVolumeSupported, smallVolume } from "../helpers/small-volume";
import { torrentFile } from "../helpers/torrent-files";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const slow = 256 * 1024;

async function expectContent(path: string, bytes: Uint8Array) {
  expect(Buffer.compare(await Bun.file(path).bytes(), bytes)).toBe(0);
}

const names = async (folder: string) =>
  (await readdir(folder)).filter((name) => !name.endsWith(".parts"));

const detailOf = async ({ client }: Server, id: string) =>
  success(await client.torrents({ id }).get());

const inspected = (server: Server, id: string) =>
  waitFor(
    async () => await detailOf(server, id),
    ({ status }) => status === "seeding" || status === "error",
  );

const partlyDownloaded = (server: Server, id: string) =>
  waitFor(
    async () => await detailOf(server, id),
    ({ downloaded, progress }) => (downloaded ?? 0) > 0 && (progress ?? 1) < 1,
  );

const comparing = (app: Application) =>
  waitFor(
    async () => await openDigests(app),
    (count) => count > 0,
  );

test.each<{
  lose: (server: Server, source: Peer, original: string) => Promise<void>;
  name: string;
}>([
  {
    lose: async ({ client }, { id }, original) => {
      await rm(original);
      await waitFor(
        async () => {
          await client.torrents({ id }).verify.post();
          return success(await client.torrents({ id }).get());
        },
        ({ storageIssue }) => storageIssue !== null,
      );
      await waitFor(
        async () => await client.torrents({ id }).repair.post(),
        ({ status }) => status !== 409,
      );
    },
    name: "repaired after losing its original",
  },
  {
    lose: async ({ client }, { id, magnet }) => {
      success(await client.torrents({ id }).delete({ deleteFiles: true }));
      success(await client.torrents.post({ paused: false, source: magnet }));
    },
    name: "removed with its files and added again",
  },
])(
  "the complete copies on a returned drive stay until a torrent $name is complete",
  async ({ lose }) => {
    await using source = await peer(2 * 1024 * 1024);
    await using app = await application({ entry: moveServer });
    let server = await app.start();
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    await inspected(server, source.id);
    const drive = join(app.directory, "drive");
    await interruptedDefaultMove(app, server, drive, ["copy", "before-commit"]);
    const copy = join(drive, source.filename);
    await expectContent(copy, source.bytes);
    await rename(drive, `${drive}-away`);
    server = await app.start();
    expect((await inspected(server, source.id)).status).toBe("seeding");

    success(await server.client.settings.patch({ downloadLimit: slow }));
    await lose(server, source, join(app.downloadPath, source.filename));
    await partlyDownloaded(server, source.id);
    await rename(`${drive}-away`, drive);
    await advanceClock(app, 2);
    await Bun.sleep(3000);
    expect((await detailOf(server, source.id)).progress).toBeLessThan(1);
    await expectContent(copy, source.bytes);
    expect((await names(drive)).length).toBe(2);
    expect(journalStatuses(app.directory)[0]).toBe("pending");

    success(await server.client.settings.patch({ downloadLimit: 0 }));
    expect((await inspected(server, source.id)).status).toBe("seeding");
    await settledJournals(app);
    await expectContent(join(app.downloadPath, source.filename), source.bytes);
    expect(await names(drive)).toEqual([]);
  },
  90_000,
);

test("a file that replaces the old one during the recovery of a move is kept", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { original, target } = await interruptedMove(app, source, ["copy", "after-commit"]);
  await controlMoves(app, ["digest"]);
  const server = await app.start();
  await comparing(app);
  const other = new Uint8Array(source.bytes.length).fill(9);
  await rename(original, `${original}.moved`);
  await Bun.write(original, other);
  await controlMoves(app, []);
  const held = await waitFor(
    async () => await detailOf(server, source.id),
    ({ status }) => status !== "moving",
  );
  await expectContent(original, other);
  await expectContent(target, source.bytes);
  expect(held.storageIssue?.kind).toBe("unfinished-operation");
  expect(journalStatuses(app.directory)).toEqual(["pending"]);
}, 60_000);

test("a file that replaces the new one while a move is undone is kept", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await inspected(server, source.id);
  const library = join(app.directory, "library");
  await interruptedDefaultMove(app, server, library, ["copy", "before-commit"]);
  await controlMoves(app, ["compared"]);
  server = await app.start();
  await comparing(app);
  const target = join(library, source.filename);
  const other = new Uint8Array(source.bytes.length).fill(9);
  await rename(target, `${target}.moved`);
  await Bun.write(target, other);
  await controlMoves(app, []);
  expect((await inspected(server, source.id)).status).toBe("seeding");
  await waitFor(
    () => journalStatuses(app.directory),
    ([status]) => status === "failed",
  );
  await expectContent(target, other);
  await expectContent(join(app.downloadPath, source.filename), source.bytes);
}, 60_000);

test.each([
  { controls: ["copy", "after-commit"] as const, side: "old" },
  { controls: ["copy", "before-commit"] as const, side: "new" },
])(
  "no torrent can be added or located on the $side files of an interrupted move",
  async ({ controls, side }) => {
    await using source = await peer();
    const other = await torrentFile(source.filename);
    const added = await torrentFile(source.filename);
    await using app = await application({ entry: moveServer });
    const { original, target } = await interruptedMove(app, source, [...controls]);
    const folder = dirname(side === "old" ? original : target);
    await controlMoves(app, ["digest"]);
    const server = await app.start();
    await comparing(app);
    const { client } = server;
    success(
      await client.torrents.file.post({
        downloadPath: join(app.directory, "elsewhere"),
        file: other.file,
        paused: "true",
      }),
    );
    const located = await client.torrents({ id: other.id }).locate.post({ downloadPath: folder });
    expect(located.status).toBe(409);
    const refused = await client.torrents.file.post({
      downloadPath: folder,
      file: added.file,
      paused: "true",
    });
    expect(refused.status).toBe(409);
    await controlMoves(app, []);
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).host.get()),
      ({ finalPath }) => finalPath === null,
    );
    expect((await inspected(server, source.id)).status).toBe("seeding");
    await expectContent(target, source.bytes);
    expect(existsSync(original)).toBe(false);
  },
  60_000,
);

test("a drive that leaves during the recovery does not hold its torrent", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await inspected(server, source.id);
  const drive = join(app.directory, "drive");
  await interruptedDefaultMove(app, server, drive, ["copy", "before-commit"]);
  await controlMoves(app, ["digest"]);
  server = await app.start();
  await comparing(app);
  await rename(drive, `${drive}-away`);
  await controlMoves(app, []);
  expect((await inspected(server, source.id)).status).toBe("seeding");
  expect(journalStatuses(app.directory)).toEqual(["pending"]);

  await rename(`${drive}-away`, drive);
  expect(await settledJournals(app)).toEqual(["failed"]);
  expect(await names(drive)).toEqual([]);
  await expectContent(join(app.downloadPath, source.filename), source.bytes);
}, 60_000);

test("removing a held torrent leaves the interrupted move to the other torrents", async () => {
  await using source = await peer();
  await using held = await peer(65_536, "Example - 02.mkv");
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  success(await server.client.torrents.post({ paused: false, source: held.magnet }));
  await inspected(server, source.id);
  await inspected(server, held.id);
  const other = join(app.directory, "other");
  await mkdir(other);
  await Bun.write(join(other, held.filename), held.bytes);
  success(await server.client.torrents({ id: held.id }).locate.post({ downloadPath: other }));
  await inspected(server, held.id);
  const drive = join(app.directory, "drive");
  await interruptedDefaultMove(app, server, drive, ["copy", "before-commit"]);
  await rename(drive, `${drive}-away`);
  await rename(other, `${other}-away`);
  server = await app.start();
  expect((await inspected(server, source.id)).status).toBe("seeding");
  expect((await inspected(server, held.id)).storageIssue?.kind).toBe("unfinished-operation");
  success(await server.client.torrents({ id: held.id }).delete({ deleteFiles: false }));
  expect(journalStatuses(app.directory)).toEqual(["pending"]);

  await rename(`${drive}-away`, drive);
  await rename(`${other}-away`, other);
  await settledJournals(app);
  expect(existsSync(join(drive, source.filename))).toBe(false);
  await expectContent(join(app.downloadPath, source.filename), source.bytes);
  await expectContent(join(other, held.filename), held.bytes);
}, 60_000);

test("a verified download moves at once after an earlier refusal", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const server = await app.start();
  const occupied = join(app.downloadPath, source.filename);
  await Bun.write(occupied, "Another file of the user");
  success(
    await server.client.settings.patch({ incompletePath: join(app.directory, "incomplete") }),
  );
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  const host = async () => success(await server.client.torrents({ id: source.id }).host.get());
  await waitFor(host, ({ moveError }) => moveError !== null);
  await inspected(server, source.id);
  await rm(occupied);
  success(
    await waitFor(
      async () => await server.client.torrents({ id: source.id }).repair.post(),
      ({ status }) => status !== 409,
    ),
  );
  await waitFor(host, ({ finalPath }) => finalPath === null);
  await expectContent(occupied, source.bytes);
}, 60_000);

test.skipIf(process.platform !== "darwin")(
  "a recovery that publishes a file again empties the drive caches before deleting the original",
  async () => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    const { original, target } = await interruptedMove(app, source, ["after-commit"]);
    await rm(target);
    const server = await app.start();
    await inspected(server, source.id);
    await expectContent(target, source.bytes);
    expect(existsSync(original)).toBe(false);
    expect(await flushedBeforeDeletion(app)).toBe(true);
  },
  60_000,
);

test("a copy interrupted beside a torrent that lists the same final file leaves nothing hidden", async () => {
  await using source = await peer();
  const other = await torrentFile(source.filename);
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  const { client } = server;
  success(await client.torrents.file.post({ file: other.file, paused: "true" }));
  success(await client.settings.patch({ incompletePath: join(app.directory, "incomplete") }));
  await controlMoves(app, ["copy", "digest"]);
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await comparing(app);
  await server.kill();
  expect(await names(app.downloadPath)).toEqual([expect.stringContaining(".tofu-move-")]);

  await controlMoves(app, []);
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).host.get()),
    ({ finalPath }) => finalPath === null,
  );
  await inspected(server, source.id);
  await expectContent(join(app.downloadPath, source.filename), source.bytes);
  expect(await names(app.downloadPath)).toEqual([source.filename]);
  expect(journalStatuses(app.directory)).toEqual(["failed", "done"]);
}, 60_000);

test("a database failure after a move is retried without a restart", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await inspected(server, source.id);
  receiptUpdates(app.directory, false, "done");
  const library = join(app.directory, "library");
  const move = await defaultMove(server.client, library);
  expect(move.error).toMatchObject({
    status: 409,
    value: { detail: expect.stringContaining("The files were moved") },
  });
  await expectContent(join(library, source.filename), source.bytes);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);

  receiptUpdates(app.directory, true);
  expect(await settledJournals(app)).toEqual(["done"]);
  expect(await inspected(server, source.id)).toMatchObject({ error: null, status: "seeding" });
}, 60_000);

test.skipIf(process.platform !== "linux" || !hardLinklessVolumeSupported).each(["move", "rename"])(
  "on a drive that ignores case, a %s keeps the file of another torrent",
  async (operation) => {
    const [owner, other] = [await torrentFile("Movie.mkv"), await torrentFile("movie.mkv")];
    await using drive = await smallVolume({ hardLinks: false });
    await using app = await application();
    const server = await app.start();
    const { client } = server;
    const path = join(drive.path, owner.name);
    await Bun.write(path, owner.bytes);
    for (const { file, id } of [owner, other]) {
      // biome-ignore lint/performance/noAwaitInLoops: The second torrent claims the file of the first one.
      success(await client.torrents.file.post({ file, paused: "true" }));
      success(await client.torrents({ id }).locate.post({ downloadPath: drive.path }));
    }
    const archive = join(app.directory, "archive");
    const { id: categoryId } = success(
      await client.destinations.post({ downloadPath: archive, name: "Archive" }),
    );
    const torrent = client.torrents({ id: owner.id });
    success(
      operation === "move"
        ? await torrent.organization.put({ autoManaged: true, categoryId, tags: [] })
        : await torrent.rename.post({ name: "Film.mkv", path: owner.name }),
    );
    await expectContent(path, owner.bytes);
    await expectContent(
      operation === "move" ? join(archive, owner.name) : join(drive.path, "Film.mkv"),
      owner.bytes,
    );
  },
  60_000,
);

test.skipIf(process.platform !== "linux")(
  "a rename that only changes the case leaves one name",
  async () => {
    const torrent = await torrentFile("Movie.mkv");
    await using app = await application();
    const { client } = await app.start();
    const library = join(app.directory, "library");
    await Bun.write(join(library, torrent.name), torrent.bytes);
    success(await client.torrents.file.post({ file: torrent.file, paused: "true" }));
    success(await client.torrents({ id: torrent.id }).locate.post({ downloadPath: library }));
    success(
      await client
        .torrents({ id: torrent.id })
        .rename.post({ name: "movie.mkv", path: torrent.name }),
    );
    expect(await names(library)).toEqual(["movie.mkv"]);
  },
  60_000,
);
