import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import type { MoveControl } from "../helpers/interrupted-move";
import {
  advanceClock,
  controlMoves,
  interruptedMove,
  moveServer,
  openDigests,
} from "../helpers/interrupted-move";
import { journalStatuses } from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { torrentFile } from "../helpers/torrent-files";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const caseInsensitive = process.platform !== "linux";
const claimedByAnotherTorrent = {
  status: 409,
  value: { detail: expect.stringContaining("already used by another torrent") },
};

const sameName = (name: string) => (caseInsensitive ? name.toUpperCase() : name);

async function expectContent(path: string, bytes: Uint8Array) {
  expect(Buffer.compare(await Bun.file(path).bytes(), bytes)).toBe(0);
}

const names = async (folder: string) =>
  (await readdir(folder)).filter((name) => !name.endsWith(".parts"));

const hostOf = async ({ client }: Server, id: string) =>
  success(await client.torrents({ id }).host.get());

const detailOf = async ({ client }: Server, id: string) =>
  success(await client.torrents({ id }).get());

async function download({ client }: Server, source: Peer, incompletePath: string) {
  success(await client.settings.patch({ incompletePath }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
}

async function moved(server: Server, id: string) {
  await waitFor(
    async () => await hostOf(server, id),
    ({ finalPath }) => finalPath === null,
  );
  await waitFor(
    async () => await detailOf(server, id),
    ({ status }) => status !== "moving",
  );
}

const postponed = (server: Server, id: string, reason: string) =>
  waitFor(
    async () => await hostOf(server, id),
    ({ moveError }) => moveError?.includes(reason) === true,
  );

const settled = (server: Server, id: string) =>
  waitFor(
    async () => await detailOf(server, id),
    ({ status }) => status === "seeding" || status === "error",
  );

async function occupiedMove(app: Application, source: Peer) {
  const incomplete = join(app.directory, "incomplete");
  const occupied = join(app.downloadPath, source.filename);
  const server = await app.start();
  await Bun.write(occupied, "Another file of the user");
  await download(server, source, incomplete);
  await postponed(server, source.id, "already in the final folder");
  await settled(server, source.id);
  return { file: join(incomplete, source.id, source.filename), incomplete, occupied, server };
}

test("another torrent cannot claim the final name while a finished download moves to it", async () => {
  await using source = await peer();
  const other = await torrentFile(sameName(source.filename));
  await using app = await application({ entry: moveServer });
  await controlMoves(app, ["hold"]);
  const server = await app.start();
  await download(server, source, join(app.directory, "incomplete"));
  await waitFor(
    async () => (existsSync(app.downloadPath) ? await readdir(app.downloadPath) : []),
    (found) => found.some((name) => name.startsWith(".tofu-move-")),
  );
  const { client } = server;
  success(
    await client.torrents.file.post({
      downloadPath: join(app.directory, "elsewhere"),
      file: other.file,
      paused: "true",
    }),
  );
  const refused = await client
    .torrents({ id: other.id })
    .locate.post({ downloadPath: app.downloadPath });
  expect(refused.error).toMatchObject(claimedByAnotherTorrent);

  await controlMoves(app, []);
  await moved(server, source.id);
  await expectContent(join(app.downloadPath, source.filename), source.bytes);
}, 60_000);

test("a finished download does not take the final name of another torrent's missing file", async () => {
  await using source = await peer();
  const owner = await torrentFile(sameName(source.filename));
  await using app = await application({ entry: moveServer });
  const server = await app.start();
  const { client } = server;
  const claimed = join(app.downloadPath, owner.name);
  await Bun.write(claimed, owner.bytes);
  success(
    await client.torrents.file.post({
      downloadPath: join(app.directory, "elsewhere"),
      file: owner.file,
      paused: "true",
    }),
  );
  success(await client.torrents({ id: owner.id }).locate.post({ downloadPath: app.downloadPath }));
  await rm(claimed);
  const incomplete = join(app.directory, "incomplete");
  await download(server, source, incomplete);
  const waiting = await postponed(server, source.id, owner.id.slice(0, 8));
  expect(waiting.savePath).toBe(join(incomplete, source.id));
  expect(await names(app.downloadPath)).toEqual([]);

  success(await client.torrents({ id: owner.id }).delete({ deleteFiles: false }));
  await advanceClock(app, 2);
  await moved(server, source.id);
  await expectContent(join(app.downloadPath, source.filename), source.bytes);
}, 60_000);

test("another torrent cannot claim an old copy that an interrupted move is about to delete", async () => {
  await using source = await peer();
  const other = await torrentFile(sameName(source.filename));
  await using app = await application({ entry: moveServer });
  const { original, target } = await interruptedMove(app, source, ["copy", "after-commit"]);
  await controlMoves(app, ["digest"]);
  const server = await app.start();
  await waitFor(
    async () => await openDigests(app),
    (count) => count > 0,
  );
  const { client } = server;
  success(
    await client.torrents.file.post({
      downloadPath: join(app.directory, "elsewhere"),
      file: other.file,
      paused: "true",
    }),
  );
  const refused = await client
    .torrents({ id: other.id })
    .locate.post({ downloadPath: dirname(original) });
  expect(refused.error).toMatchObject(claimedByAnotherTorrent);

  await controlMoves(app, []);
  await moved(server, source.id);
  await settled(server, source.id);
  expect(existsSync(original)).toBe(false);
  await expectContent(target, source.bytes);
}, 60_000);

test("a torrent located on the copy of its undone move keeps that copy", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await settled(server, source.id);
  const library = join(app.directory, "library");
  await controlMoves(app, ["copy", "before-commit"]);
  await Promise.allSettled([
    server.client
      .destinations({ id: "default" })
      .put({ downloadPath: library, moveFiles: true, name: "Downloads" }),
    server.child.exited,
  ]);
  await server.stop();
  await rename(library, `${library}-away`);
  await controlMoves(app, []);
  server = await app.start();
  await settled(server, source.id);
  await controlMoves(app, ["digest"]);
  await rename(`${library}-away`, library);
  await advanceClock(app, 2);
  await waitFor(
    async () => await openDigests(app),
    (count) => count > 0,
  );
  success(await server.client.torrents({ id: source.id }).locate.post({ downloadPath: library }));
  await controlMoves(app, []);
  await waitFor(
    () => journalStatuses(app.directory),
    ([status]) => status === "failed",
  );
  await expectContent(join(library, source.filename), source.bytes);
  expect(await names(library)).toEqual([source.filename]);
  expect(await detailOf(server, source.id)).toMatchObject({ error: null, storageIssue: null });
}, 60_000);

test("removing a download with its data deletes it before and after its move, never a replaced file", async () => {
  await using pending = await peer();
  await using app = await application({ entry: moveServer });
  const { file, incomplete, occupied, server } = await occupiedMove(app, pending);
  const torrent = server.client.torrents({ id: pending.id });
  const replaceWith = async (path: string) => {
    await rename(path, `${path}.original`);
    await Bun.write(path, new Uint8Array(pending.bytes.length).fill(9));
  };
  const restore = async (path: string) => await rename(`${path}.original`, path);

  success(await torrent.pause.post());
  await replaceWith(file);
  expect((await torrent.delete({ deleteFiles: true })).status).toBe(409);
  await expectContent(file, new Uint8Array(pending.bytes.length).fill(9));
  await restore(file);
  success(await torrent.delete({ deleteFiles: true }));
  expect(await readdir(incomplete)).toEqual([]);
  expect(await Bun.file(occupied).text()).toBe("Another file of the user");

  await rm(occupied);
  success(await server.client.torrents.post({ paused: false, source: pending.magnet }));
  await waitFor(
    async () => await detailOf(server, pending.id),
    ({ status }) => status === "seeding",
  );
  await moved(server, pending.id);
  await settled(server, pending.id);
  success(await torrent.pause.post());
  await replaceWith(occupied);
  expect((await torrent.delete({ deleteFiles: true })).status).toBe(409);
  await expectContent(occupied, new Uint8Array(pending.bytes.length).fill(9));
  await restore(occupied);
  success(await torrent.delete({ deleteFiles: true }));
  expect(existsSync(occupied)).toBe(false);
  expect(await readdir(incomplete)).toEqual([]);
}, 60_000);

test("linked incomplete and final folders keep their chosen paths and are not followed elsewhere", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { directory, downloadPath } = app;
  const [realIncomplete, realFinal, elsewhere] = ["real incomplete", "real final", "elsewhere"].map(
    (name) => join(directory, name),
  ) as [string, string, string];
  await Promise.all([realIncomplete, realFinal, elsewhere].map((path) => mkdir(path)));
  const incomplete = join(directory, "incomplete");
  await symlink(realIncomplete, incomplete, "junction");
  await rm(downloadPath, { force: true, recursive: true });
  await symlink(realFinal, downloadPath, "junction");
  const occupied = join(realFinal, source.filename);
  await Bun.write(occupied, "Another file of the user");
  const server = await app.start();
  await download(server, source, incomplete);
  const waiting = await postponed(server, source.id, "already in the final folder");
  expect(waiting).toMatchObject({
    finalPath: downloadPath,
    savePath: join(incomplete, source.id),
  });
  await expectContent(join(realIncomplete, source.id, source.filename), source.bytes);

  await rm(downloadPath);
  await symlink(elsewhere, downloadPath, "junction");
  await advanceClock(app, 2);
  await postponed(server, source.id, "The final folder is unavailable");
  expect(await readdir(elsewhere)).toEqual([]);

  await rm(downloadPath);
  await symlink(realFinal, downloadPath, "junction");
  await rm(occupied);
  await advanceClock(app, 10);
  await moved(server, source.id);
  expect(await settled(server, source.id)).toMatchObject({ error: null, status: "seeding" });
  await expectContent(occupied, source.bytes);
  expect(await names(realFinal)).toEqual([source.filename]);
  expect(await readdir(realIncomplete)).toEqual([]);
  expect((await hostOf(server, source.id)).savePath).toBe(downloadPath);
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: true }));
  expect(existsSync(occupied)).toBe(false);
}, 60_000);

test.each<{ controls: MoveControl[]; name: string }>([
  { controls: ["before-commit"], name: "before its commit" },
  { controls: ["after-commit"], name: "after its commit" },
])(
  "a move interrupted $name waits for the drive behind its link",
  async ({ controls }) => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    const real = join(app.directory, "real");
    const elsewhere = join(app.directory, "elsewhere");
    const link = join(app.directory, "link");
    await Promise.all([real, elsewhere].map((path) => mkdir(path)));
    await symlink(real, link, "junction");
    const { original } = await interruptedMove(app, source, controls, link);
    const kept = await names(real);
    await rm(link);
    await symlink(elsewhere, link, "junction");
    const stranger = join(elsewhere, source.filename);
    await Bun.write(stranger, "Another file of the user");
    const server = await app.start();
    await waitFor(
      async () => await detailOf(server, source.id),
      ({ status }) => status !== "moving",
    );
    await advanceClock(app, 2);
    await Bun.sleep(2000);
    expect(await Bun.file(stranger).text()).toBe("Another file of the user");
    expect(await names(elsewhere)).toEqual([source.filename]);
    expect(await names(real)).toEqual(kept);
    await expectContent(original, source.bytes);
    expect(journalStatuses(app.directory)).toEqual(["pending"]);

    await rm(link);
    await symlink(real, link, "junction");
    await advanceClock(app, 20);
    await waitFor(
      () => journalStatuses(app.directory),
      (statuses) => !statuses.includes("pending"),
    );
    await moved(server, source.id);
    await expectContent(join(real, source.filename), source.bytes);
    expect(await names(real)).toEqual([source.filename]);
    expect(await Bun.file(stranger).text()).toBe("Another file of the user");
    expect(existsSync(original)).toBe(false);
  },
  60_000,
);

test("a failed locate keeps a postponed move, and a successful one ends it", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { file, incomplete, occupied, server } = await occupiedMove(app, source);
  const torrent = server.client.torrents({ id: source.id });
  const longer = join(app.directory, "longer");
  await Bun.write(
    join(longer, source.filename),
    Buffer.concat([source.bytes, new Uint8Array(source.bytes.length)]),
  );
  const before = await hostOf(server, source.id);
  expect((await torrent.locate.post({ downloadPath: longer })).status).toBe(409);
  expect(await hostOf(server, source.id)).toMatchObject({
    finalPath: before.finalPath,
    moveError: before.moveError,
    savePath: join(incomplete, source.id),
  });
  await expectContent(file, source.bytes);

  const located = join(app.directory, "located");
  await Bun.write(join(located, source.filename), source.bytes);
  await settled(server, source.id);
  success(await torrent.locate.post({ downloadPath: located }));
  await rm(occupied);
  await advanceClock(app, 20);
  await Bun.sleep(3000);
  expect(await hostOf(server, source.id)).toMatchObject({
    finalPath: null,
    moveError: null,
    savePath: located,
  });
  expect(existsSync(occupied)).toBe(false);
  await expectContent(join(located, source.filename), source.bytes);
}, 60_000);

test("a failed locate does not cancel the automatic move that follows", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { occupied, server } = await occupiedMove(app, source);
  const longer = join(app.directory, "longer");
  await Bun.write(
    join(longer, source.filename),
    Buffer.concat([source.bytes, new Uint8Array(source.bytes.length)]),
  );
  const { client } = server;
  expect(
    (await client.torrents({ id: source.id }).locate.post({ downloadPath: longer })).status,
  ).toBe(409);
  await rm(occupied);
  success(await client.torrents({ id: source.id }).resume.post());
  await advanceClock(app, 20);
  await moved(server, source.id);
  await settled(server, source.id);
  await expectContent(occupied, source.bytes);
  expect(await readdir(join(app.directory, "incomplete"))).toEqual([]);
}, 60_000);

test("a move that meets the check of a starting torrent runs as soon as the check ends", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { occupied, server } = await occupiedMove(app, source);
  const heldCheck = join(app.directory, "state", "held-check");
  const { settings } = server.client;
  const queue = { enabled: true, maxActive: 0, maxDownloads: 0, maxSeeds: 0 };
  success(await settings.patch({ queue }));
  await waitFor(
    async () => await detailOf(server, source.id),
    ({ status }) => status === "queued",
  );
  await rm(occupied);
  await controlMoves(app, ["inspect"]);
  await Bun.write(heldCheck, "");
  const starting = Promise.all([settings.patch({ queue: { ...queue, enabled: false } })]);
  await waitFor(
    async () => await detailOf(server, source.id),
    ({ status }) => status !== "queued",
  );
  await advanceClock(app, 20);
  await waitFor(
    async () => await detailOf(server, source.id),
    ({ status }) => status === "moving",
  );
  await controlMoves(app, []);
  await waitFor(
    async () => await detailOf(server, source.id),
    ({ status }) => status === "checking",
  );
  await rm(heldCheck);
  const [started] = await starting;
  success(started);
  await moved(server, source.id);
  await expectContent(occupied, source.bytes);
}, 60_000);

test("a finished download moves only after its verification ends, however long it takes", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { file, occupied, server } = await occupiedMove(app, source);
  const state = join(app.directory, "state");
  await Bun.write(join(state, "moving-check"), "");
  await Bun.write(join(state, "held-check"), "");
  success(await server.client.bulk.post({ action: "verify", ids: [source.id] }));
  await waitFor(
    async () => await detailOf(server, source.id),
    ({ status }) => status === "checking",
  );
  await rm(occupied);
  await advanceClock(app, 20);
  await Bun.sleep(3000);
  expect((await detailOf(server, source.id)).status).toBe("checking");
  expect((await hostOf(server, source.id)).finalPath).toBe(app.downloadPath);
  await expectContent(file, source.bytes);

  await rm(join(state, "held-check"));
  await moved(server, source.id);
  await expectContent(occupied, source.bytes);
  expect(await settled(server, source.id)).toMatchObject({
    status: "seeding",
    verificationError: null,
  });
}, 60_000);
