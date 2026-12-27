import { expect, test } from "bun:test";
import { chmod, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import {
  committedDetach,
  interruptedMove,
  journalStatuses,
  receiptUpdates,
} from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { provisionalReuse } from "../helpers/reuse-recovery";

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
  const { error, status, storageIssue } = success(await torrent.get());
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
    detail: expect.stringContaining(held.error ?? "no reason"),
    id: blocked.id,
    outcome: "failed" as const,
    status: 409,
  };

  expect(success(await bulk.post({ action: "resume", ids })).results).toEqual([
    refused,
    { id: other.id, outcome: "done" },
  ]);
  expect(success(await bulk.post({ action: "verify", ids })).results).toEqual([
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
  expect(success(removed).results).toEqual([refused, { id: other.id, outcome: "done" }]);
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
  const { source: shared, target } = await committedDetach(app.directory, source.id);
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
  const { source: shared, target } = await committedDetach(app.directory, source.id);
  await rm(shared);

  const server = await app.start();
  await seeding(server, source);
  expect(await exists(target)).toBe(true);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("a database failure stops the recovery instead of holding a torrent", async () => {
  await using source = await peer();
  await using app = await application();
  await downloaded(app, [source]);
  await interruptedMove(app.directory, [source.id]);
  receiptUpdates(app.directory, false);
  await expect(app.start()).rejects.toThrow("refused by the test");

  receiptUpdates(app.directory, true);
  const server = await app.start();
  await seeding(server, source);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);
