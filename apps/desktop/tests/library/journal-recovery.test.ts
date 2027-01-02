import { expect, test } from "bun:test";
import { chmod, link, rename, rm, truncate } from "node:fs/promises";
import { dirname, join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { advanceClock, controlMoves, moveServer, openDigests } from "../helpers/interrupted-move";
import {
  interruptedDetach,
  interruptedMove,
  journalStatuses,
  markShared,
  receiptUpdates,
  renumberVolume,
} from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { provisionalReuse } from "../helpers/reuse-recovery";
import { torrentFile } from "../helpers/torrent-files";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const strangerContent = "written by another program";

const seeding = ({ client }: Server, { id }: Peer) =>
  waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding",
  );

async function downloaded(app: Application, sources: Peer[]) {
  const server = await app.start();
  for (const source of sources) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent completes before the next one starts.
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    await seeding(server, source);
  }
  await server.stop();
}

async function replacedByStranger(path: string) {
  const original = `${path}.original`;
  await rename(path, original);
  await Bun.write(path, strangerContent);
  return { restore: () => rename(original, path) };
}

const exists = (path: string) => Bun.file(path).exists();

async function expectHeld({ client }: Server, { filename, id }: Peer) {
  const torrent = client.torrents({ id });
  const { error, status, storageIssue } = await waitFor(
    async () => success(await torrent.get()),
    (current) => current.status !== "moving",
  );
  expect(status).toBe("error");
  expect(error).not.toBeNull();
  expect(storageIssue).not.toBeNull();
  const refused = [
    await torrent.resume.post(),
    await torrent.verify.post(),
    await torrent.repair.post(),
    await torrent.options.patch({ forceStart: true }),
    await torrent.organization.put({ autoManaged: true, categoryId: null, tags: [] }),
    await torrent.rename.post({ name: "Renamed.mkv", path: filename }),
    await torrent.delete({ deleteFiles: true }),
  ];
  expect(refused.map((result) => result.status)).toEqual(refused.map(() => 409));
  expect(success(await torrent.get()).status).toBe("error");
}

test("a committed move whose old source changed holds only its torrent until it can finish", async () => {
  await using blocked = await peer();
  await using other = await peer(undefined, "Example - 02.mkv");
  await using app = await application();
  await downloaded(app, [blocked, other]);
  const [kept, finished] = await interruptedMove(app.directory, [blocked.id, other.id]);
  if (!(kept && finished)) {
    throw new Error("The move must relocate both torrents");
  }
  const { restore } = await replacedByStranger(kept.source);

  let server = await app.start();
  await expectHeld(server, blocked);
  await seeding(server, other);
  expect(await exists(finished.source)).toBe(false);
  await server.stop();

  server = await app.start();
  await expectHeld(server, blocked);
  await seeding(server, other);
  expect(await Bun.file(kept.source).text()).toBe(strangerContent);
  expect(new Uint8Array(await Bun.file(kept.target).arrayBuffer())).toEqual(
    new Uint8Array(blocked.bytes),
  );
  expect(journalStatuses(app.directory)).toEqual(["pending"]);

  const { network } = success(await server.client.settings.get());
  if (!network) {
    throw new Error("The settings must include the network");
  }
  success(await server.client.settings.patch({ network: { ...network, encryption: "required" } }));
  await expectHeld(server, blocked);

  await restore();
  success(await server.client.torrents({ id: blocked.id }).repair.post());
  await seeding(server, blocked);
  expect(success(await server.client.torrents({ id: blocked.id }).get()).storageIssue).toBeNull();
  expect(await exists(kept.source)).toBe(false);
  expect(await exists(kept.target)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("a torrent that only lists the path of a moved file is not held by the unfinished move", async () => {
  await using moved = await peer();
  const listing = await torrentFile(moved.filename);
  await using app = await application();
  await downloaded(app, [moved]);
  let server = await app.start();
  success(
    await server.client.torrents.file.post({
      downloadPath: join(app.directory, "moved"),
      file: listing.file,
      paused: "true",
    }),
  );
  await server.stop();
  const [kept] = await interruptedMove(app.directory, [moved.id]);
  if (!kept) {
    throw new Error("The move must relocate the torrent");
  }
  await replacedByStranger(kept.source);
  server = await app.start();
  await expectHeld(server, moved);
  expect(success(await server.client.torrents({ id: listing.id }).get()).storageIssue).toBeNull();
}, 60_000);

test("bulk actions refuse a held torrent with its reason, keep its files and change the others", async () => {
  await using blocked = await peer();
  await using other = await peer(undefined, "Example - 02.mkv");
  await using app = await application();
  await downloaded(app, [blocked, other]);
  const [kept, finished] = await interruptedMove(app.directory, [blocked.id, other.id]);
  if (!(kept && finished)) {
    throw new Error("The move must relocate both torrents");
  }
  await replacedByStranger(kept.source);

  const server = await app.start();
  await seeding(server, other);
  const { client } = server;
  const { bulk, torrents } = client;
  const ids = [blocked.id, other.id];
  const [held, free] = await Promise.all(
    ids.map(async (id) => success(await torrents({ id }).get())),
  );
  if (!(held && free)) {
    throw new Error("Both torrents must be in the library");
  }
  const refused = {
    detail: expect.stringContaining("Its details explain what to do"),
    id: blocked.id,
    outcome: "failed" as const,
    status: 409,
  };

  expect((await bulk.post({ action: "resume", ids })).data?.results).toEqual([
    refused,
    { id: other.id, outcome: "done" },
  ]);
  expect((await bulk.post({ action: "verify", ids })).data?.results).toEqual([
    refused,
    { id: other.id, outcome: "started" },
  ]);
  expect(success(await torrents({ id: blocked.id }).get())).toMatchObject({
    awaitingVerification: false,
    verificationError: null,
  });
  const removed = await bulk.post({
    action: "remove",
    deleteFiles: true,
    torrents: [held, free].map(({ addedAt, id }) => ({ addedAt, id })),
  });
  expect(removed.data?.results).toEqual([refused, { id: other.id, outcome: "done" }]);
  await expectHeld(server, blocked);
  expect(await exists(kept.source)).toBe(true);
  expect(await exists(kept.target)).toBe(true);
  expect(await exists(finished.target)).toBe(false);
  expect(success(await bulk.post({ action: "pause", ids: [blocked.id] })).results).toEqual([
    { id: blocked.id, outcome: "done" },
  ]);
}, 60_000);

test("removing a held torrent keeps both copies, even once the rest of its move finishes", async () => {
  await using removed = await peer();
  await using other = await peer(undefined, "Example - 02.mkv");
  await using app = await application();
  await downloaded(app, [removed, other]);
  const files = await interruptedMove(app.directory, [removed.id, other.id]);
  const [kept, finished] = files;
  if (!(kept && finished)) {
    throw new Error("The move must relocate both torrents");
  }
  const replaced = await Promise.all(files.map((file) => replacedByStranger(file.source)));

  const server = await app.start();
  await expectHeld(server, removed);
  await expectHeld(server, other);
  success(await server.client.torrents({ id: removed.id }).delete({ deleteFiles: false }));
  expect(journalStatuses(app.directory)).toEqual(["pending"]);
  expect(await exists(kept.staged)).toBe(false);

  await Promise.all(replaced.map(({ restore }) => restore()));
  success(await server.client.torrents({ id: other.id }).repair.post());
  await seeding(server, other);
  expect(await exists(kept.source)).toBe(true);
  expect(await exists(kept.target)).toBe(true);
  expect(await exists(finished.source)).toBe(false);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("removing the last torrent held by an operation closes it without deleting anything", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const { source: shared, target } = await interruptedDetach(app.directory, source.id);
  await replacedByStranger(shared);

  let server = await app.start();
  await expectHeld(server, source);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: false }));
  expect(journalStatuses(app.directory)).toEqual(["failed"]);
  await server.stop();

  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toHaveLength(0);
  expect(await Bun.file(shared).text()).toBe(strangerContent);
  expect(await exists(target)).toBe(true);
}, 60_000);

test.skipIf(process.platform === "win32")(
  "the app opens when an old source cannot be deleted, and the next start finishes the move",
  async () => {
    await using source = await peer();
    await using app = await application();
    await downloaded(app, [source]);
    const [moved] = await interruptedMove(app.directory, [source.id]);
    if (!moved) {
      throw new Error("The move must relocate the torrent");
    }
    await chmod(app.downloadPath, 0o500);
    let server = await app.start();
    await expectHeld(server, source);
    expect(await exists(moved.source)).toBe(true);
    await server.stop();
    await chmod(app.downloadPath, 0o700);

    server = await app.start();
    await seeding(server, source);
    expect(await exists(moved.source)).toBe(false);
    expect(journalStatuses(app.directory)).toEqual(["done"]);
  },
  60_000,
);

test("a replaced file of an unpublished shared copy does not keep the app or its source closed", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const original = join(app.downloadPath, source.filename);
  const { linked } = await provisionalReuse(
    app.directory,
    original,
    "Other release/file.bin",
    "b".repeat(40),
  );
  await replacedByStranger(linked);

  let server = await app.start();
  await seeding(server, source);
  expect(await Bun.file(linked).text()).toBe(strangerContent);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);
  await server.stop();

  await rm(linked);
  server = await app.start();
  await seeding(server, source);
  expect(await exists(original)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["failed"]);
}, 60_000);

test("a neighbour of a held torrent finishes its download and is not marked as shared", async () => {
  await using blocked = await peer();
  await using partial = await peer(2 * 1024 * 1024, "Example - 02.mkv");
  await using app = await application();
  await downloaded(app, [blocked]);
  let server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 256 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: partial.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: partial.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) > 0 && (torrent.progress ?? 1) < 1,
  );
  await server.stop();
  const [kept, moved] = await interruptedMove(app.directory, [blocked.id, partial.id]);
  if (!(kept && moved)) {
    throw new Error("The move must relocate both torrents");
  }
  await replacedByStranger(kept.source);

  server = await app.start();
  await expectHeld(server, blocked);
  success(await server.client.settings.patch({ downloadLimit: 0 }));
  expect((await seeding(server, partial)).sharedData).toBe(false);
  expect(new Uint8Array(await Bun.file(moved.target).arrayBuffer())).toEqual(
    new Uint8Array(partial.bytes),
  );
  expect(await exists(moved.staged)).toBe(false);
  expect(await exists(kept.staged)).toBe(true);
}, 60_000);

test("a changed destination without its old source keeps the intact copy until it is put back", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const [moved] = await interruptedMove(app.directory, [source.id]);
  if (!moved) {
    throw new Error("The move must relocate the torrent");
  }
  await rm(moved.source);
  await rm(moved.target);
  await Bun.write(moved.target, strangerContent);

  const server = await app.start();
  await expectHeld(server, source);
  const torrent = server.client.torrents({ id: source.id });
  expect(success(await torrent.host.get()).storageIssue?.paths).toEqual([moved.target]);
  expect(await exists(moved.staged)).toBe(true);
  success(await torrent.pause.post());

  const elsewhere = join(app.directory, "elsewhere.mkv");
  await rename(moved.target, elsewhere);
  success(await torrent.repair.post());
  expect(success(await torrent.get()).status).toBe("paused");
  success(await torrent.resume.post());
  expect((await seeding(server, source)).sharedData).toBe(false);
  expect(new Uint8Array(await Bun.file(moved.target).arrayBuffer())).toEqual(
    new Uint8Array(source.bytes),
  );
  expect(await Bun.file(elsewhere).text()).toBe(strangerContent);
  expect(await exists(moved.staged)).toBe(false);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("removing a torrent whose destination changed keeps the intact copy", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const [moved] = await interruptedMove(app.directory, [source.id]);
  if (!moved) {
    throw new Error("The move must relocate the torrent");
  }
  await rm(moved.source);
  await rm(moved.target);
  await Bun.write(moved.target, strangerContent);

  const server = await app.start();
  await expectHeld(server, source);
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: false }));
  expect(new Uint8Array(await Bun.file(moved.staged).arrayBuffer())).toEqual(
    new Uint8Array(source.bytes),
  );
  expect(await Bun.file(moved.target).text()).toBe(strangerContent);
  expect(journalStatuses(app.directory)).toEqual(["failed"]);
}, 60_000);

test("a move interrupted between its last two deletions finishes at the next start", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const [moved] = await interruptedMove(app.directory, [source.id]);
  if (!moved) {
    throw new Error("The move must relocate the torrent");
  }
  await rm(moved.source);

  const server = await app.start();
  expect((await seeding(server, source)).sharedData).toBe(false);
  expect(await exists(moved.staged)).toBe(false);
  expect(await exists(moved.target)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("an unpublished move whose original changed keeps its copies until the original is back", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const [moved] = await interruptedMove(app.directory, [source.id], false);
  if (!moved) {
    throw new Error("The move must copy the torrent");
  }
  const { restore } = await replacedByStranger(moved.source);

  const server = await app.start();
  await expectHeld(server, source);
  expect(await exists(moved.staged)).toBe(true);
  expect(await exists(moved.target)).toBe(true);
  expect(await Bun.file(moved.source).text()).toBe(strangerContent);

  await restore();
  success(await server.client.torrents({ id: source.id }).repair.post());
  await seeding(server, source);
  expect(await exists(moved.staged)).toBe(false);
  expect(await exists(moved.target)).toBe(false);
  expect(await exists(moved.source)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["failed"]);
}, 60_000);

test("a separation interrupted after its last deletion finishes at the next start", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const { source: shared, target } = await interruptedDetach(app.directory, source.id);
  await rm(shared);

  const server = await app.start();
  await seeding(server, source);
  expect(await exists(target)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("a database failure delays the recovery instead of holding a torrent", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  await downloaded(app, [source]);
  await interruptedMove(app.directory, [source.id]);
  receiptUpdates(app.directory, false);
  const server = await app.start();
  await Bun.sleep(1500);
  expect(success(await server.client.torrents({ id: source.id }).get())).toMatchObject({
    error: null,
    status: "moving",
  });
  expect(journalStatuses(app.directory)).toEqual(["pending"]);

  receiptUpdates(app.directory, true);
  await advanceClock(app, 2);
  await seeding(server, source);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("the app opens and quits while it still compares the copies of an interrupted move", async () => {
  await using resources = new AsyncDisposableStack();
  const sources: Peer[] = [];
  for (const episode of [1, 2, 3, 4, 5]) {
    // biome-ignore lint/performance/noAwaitInLoops: The peers share one engine.
    sources.push(resources.use(await peer(undefined, `Example - 0${episode}.mkv`)));
  }
  await using app = await application({ entry: moveServer });
  await downloaded(app, sources);
  const [other, ...interrupted] = sources;
  if (!other) {
    throw new Error("The test requires a torrent outside the move");
  }
  const files = await interruptedMove(
    app.directory,
    interrupted.map(({ id }) => id),
  );
  await controlMoves(app, ["digest"]);
  let server = await app.start();
  await seeding(server, other);
  await waitFor(
    async () => await openDigests(app),
    (count) => count === 2,
  );
  const { client } = server;
  await Bun.sleep(500);
  expect(await openDigests(app)).toBe(2);
  const { torrents } = success(await client.state.get());
  expect(torrents.filter(({ status }) => status === "moving")).toHaveLength(interrupted.length);
  const stopping = Date.now();
  await server.stop();
  expect(Date.now() - stopping).toBeLessThan(5000);
  expect(await Promise.all(files.map((file) => exists(file.source)))).not.toContain(false);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);

  await controlMoves(app, []);
  server = await app.start();
  for (const source of sources) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is checked on its own.
    await seeding(server, source);
  }
  expect(await Promise.all(files.map((file) => exists(file.source)))).not.toContain(true);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("interrupted operations finish on a volume that returned with another device number", async () => {
  await using moving = await peer();
  await using separating = await peer(undefined, "Example - 02.mkv");
  await using app = await application();
  await downloaded(app, [moving, separating]);
  const [moved] = await interruptedMove(app.directory, [moving.id]);
  const separated = await interruptedDetach(app.directory, separating.id);
  if (!moved) {
    throw new Error("The move must relocate the torrent");
  }
  renumberVolume(app.directory);

  const server = await app.start();
  await seeding(server, moving);
  await seeding(server, separating);
  expect(await exists(moved.source)).toBe(false);
  expect(await exists(separated.source)).toBe(false);
  expect(journalStatuses(app.directory)).toEqual(["done", "done"]);
}, 60_000);

test("a truncated moved copy leads to a working torrent and keeps the old file", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const [moved] = await interruptedMove(app.directory, [source.id]);
  if (!moved) {
    throw new Error("The move must relocate the torrent");
  }
  await truncate(moved.target, moved.size / 2);

  const server = await app.start();
  await expectHeld(server, source);
  const torrent = server.client.torrents({ id: source.id });
  expect(success(await torrent.host.get()).storageIssue?.paths).toEqual([moved.source]);
  expect(await exists(moved.staged)).toBe(false);

  const elsewhere = join(app.directory, "elsewhere.mkv");
  await rename(moved.source, elsewhere);
  success(await torrent.repair.post());
  expect(success(await torrent.get()).storageIssue?.kind).toBe("modified-files");
  success(await torrent.repair.post());
  expect((await seeding(server, source)).sharedData).toBe(false);
  const expected = new Uint8Array(source.bytes);
  expect(new Uint8Array(await Bun.file(moved.target).arrayBuffer())).toEqual(expected);
  expect(new Uint8Array(await Bun.file(elsewhere).arrayBuffer())).toEqual(expected);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("a truncated temporary copy beside a replaced file is kept until it is moved away", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const [moved] = await interruptedMove(app.directory, [source.id]);
  if (!moved) {
    throw new Error("The move must relocate the torrent");
  }
  await rm(moved.source);
  await rm(moved.target);
  await Bun.write(moved.target, strangerContent);
  await truncate(moved.staged, moved.size / 2);

  const server = await app.start();
  await expectHeld(server, source);
  const torrent = server.client.torrents({ id: source.id });
  expect(success(await torrent.host.get()).storageIssue?.paths).toEqual([moved.staged]);
  const elsewhere = join(app.directory, "elsewhere.mkv");
  await rename(moved.staged, elsewhere);
  success(await torrent.repair.post());
  expect(success(await torrent.get()).storageIssue?.kind).toBe("modified-files");
  success(await torrent.repair.post());
  await seeding(server, source);
  expect(await exists(elsewhere)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("a settled move clears a shared mark left by its own copies and keeps a real one", async () => {
  await using leftover = await peer();
  await using shared = await peer(undefined, "Example - 02.mkv");
  await using missing = await peer(undefined, "Example - 03.mkv");
  await using app = await application();
  await downloaded(app, [leftover, shared, missing]);
  const moved = await interruptedMove(app.directory, [leftover.id, shared.id, missing.id]);
  const [, linked, lost] = moved;
  if (!(linked && lost)) {
    throw new Error("The move must relocate every torrent");
  }
  await link(linked.target, join(app.directory, "elsewhere.mkv"));
  await Promise.all([lost.source, lost.staged, lost.target].map((path) => rm(path)));
  markShared(app.directory);

  const server = await app.start();
  expect((await seeding(server, leftover)).sharedData).toBe(false);
  expect((await seeding(server, shared)).sharedData).toBe(true);
  const torrent = server.client.torrents({ id: missing.id });
  const missed = await waitFor(
    async () => success(await torrent.get()),
    ({ storageIssue }) => storageIssue !== null,
  );
  expect(missed).toMatchObject({ sharedData: false, storageIssue: { kind: "missing-files" } });
  success(await torrent.repair.post());
  await seeding(server, missing);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("unpublished operations wait for a disconnected folder without holding their torrents", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  const [moved] = await interruptedMove(app.directory, [source.id], false);
  if (!moved) {
    throw new Error("The move must copy the torrent");
  }
  const disconnected = join(app.directory, "disconnected");
  const destination = dirname(moved.target);
  await rename(destination, disconnected);
  let server = await app.start();
  await seeding(server, source);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);
  await server.stop();

  await rename(disconnected, destination);
  const { linked } = await provisionalReuse(
    app.directory,
    moved.source,
    "Other release/file.bin",
    "b".repeat(40),
  );
  await rename(app.downloadPath, disconnected);
  server = await app.start();
  expect(await exists(moved.target)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["pending", "pending"]);
  await server.stop();

  await rename(disconnected, app.downloadPath);
  server = await app.start();
  expect(await exists(linked)).toBe(false);
  await waitFor(
    () => journalStatuses(app.directory),
    (statuses) => !statuses.includes("pending"),
  );
  expect(await exists(moved.target)).toBe(false);
  expect(await exists(moved.source)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["failed", "failed"]);
}, 60_000);

test.skipIf(process.platform === "win32")(
  "an old file that cannot be read asks to restore access, not to move it",
  async () => {
    await using source = await peer();
    await using app = await application();
    await downloaded(app, [source]);
    const folder = join(app.downloadPath, "Locked");
    const extra = join("Locked", "extra.bin");
    await Bun.write(join(folder, "extra.bin"), "shared");
    await interruptedDetach(app.directory, source.id, { extra: [extra] });
    await chmod(folder, 0);
    const server = await app.start();
    await expectHeld(server, source);
    const torrent = server.client.torrents({ id: source.id });
    expect(success(await torrent.get()).error).toContain("connected and writable");

    await chmod(folder, 0o700);
    success(await torrent.repair.post());
    await seeding(server, source);
    expect(await exists(join(folder, "extra.bin"))).toBe(false);
    expect(journalStatuses(app.directory)).toEqual(["done"]);
  },
  60_000,
);
