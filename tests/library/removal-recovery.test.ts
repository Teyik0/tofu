import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const databaseOf = (app: Application) => new Database(join(app.directory, "state", "tofu.sqlite"));

function removalStatuses(app: Application) {
  using db = databaseOf(app);
  return db
    .query<{ status: string }, []>(
      "SELECT status FROM operation_receipts WHERE kind = 'remove' ORDER BY createdAt",
    )
    .all()
    .map((receipt) => receipt.status);
}

function leavePendingRemoval(app: Application, id: string, result: object) {
  using db = databaseOf(app);
  db.query(
    "INSERT INTO operation_receipts (id, kind, target, status, result, createdAt) VALUES (?, 'remove', ?, 'pending', ?, ?)",
  ).run(`left-pending-${id}`, id, JSON.stringify(result), Date.now());
}

async function download({ client }: Server, source: Peer) {
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  return await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
}

const remove = ({ client }: Server, source: Peer, key: string, deleteFiles = true) =>
  client
    .torrents({ id: source.id })
    .delete({ deleteFiles }, { headers: { "idempotency-key": key } });

async function expectKept(app: Application, { client }: Server, source: Peer) {
  expect(success(await client.state.get()).torrents.map((torrent) => torrent.id)).toEqual([
    source.id,
  ]);
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(true);
}

async function refuseRemoval(app: Application, server: Server, source: Peer) {
  success(await server.client.torrents({ id: source.id }).pause.post({}));
  const away = `${app.downloadPath}-away`;
  await rename(app.downloadPath, away);
  const refused = await remove(server, source, "refused");
  expect(refused.status).toBe(409);
  await rename(away, app.downloadPath);
}

test("a refused deletion never runs again by itself, and the same request can be repeated", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  await download(server, source);
  await refuseRemoval(app, server, source);
  await server.stop();

  server = await app.start();
  await expectKept(app, server, source);

  success(await remove(server, source, "refused"));
  expect(success(await server.client.state.get()).torrents).toHaveLength(0);
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(false);
});

test("a torrent added again after a refused deletion keeps its files at the next start", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  await download(server, source);
  await refuseRemoval(app, server, source);
  success(await remove(server, source, "kept", false));
  await download(server, source);
  await server.stop();

  server = await app.start();
  await expectKept(app, server, source);
});

test("a removal left pending by an earlier version or for an earlier addition deletes nothing", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  const { addedAt } = await download(server, source);
  await server.stop();

  leavePendingRemoval(app, source.id, { deleteFiles: true });
  server = await app.start();
  await expectKept(app, server, source);
  expect(removalStatuses(app)).toEqual(["failed"]);
  await server.stop();

  using db = databaseOf(app);
  db.run("DELETE FROM operation_receipts WHERE kind = 'remove'");
  leavePendingRemoval(app, source.id, { addedAt: addedAt - 1, deleteFiles: true });
  server = await app.start();
  await expectKept(app, server, source);
  expect(removalStatuses(app)).toEqual(["failed"]);
});

test("the app opens while the drive of an interrupted deletion is missing", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  const { addedAt } = await download(server, source);
  await server.stop();

  leavePendingRemoval(app, source.id, { addedAt, deleteFiles: true });
  const away = `${app.downloadPath}-away`;
  await rename(app.downloadPath, away);
  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toHaveLength(1);
  expect(removalStatuses(app)).toEqual(["failed"]);
  await server.stop();

  await rm(app.downloadPath, { force: true, recursive: true });
  await rename(away, app.downloadPath);
  server = await app.start();
  await expectKept(app, server, source);
});

test("a deletion interrupted by a crash completes at the next start", async () => {
  await using source = await peer();
  await using app = await application({
    entry: "tests/helpers/servers/crashed-removal-server.ts",
  });
  let server = await app.start();
  await download(server, source);
  const crash = join(app.directory, "state", "crash-removal");
  await Bun.write(crash, "");
  const [interrupted] = await Promise.allSettled([remove(server, source, "crashed")]);
  expect(interrupted.status === "fulfilled" && interrupted.value.error === null).toBe(false);
  await server.child.exited;
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(true);
  expect(removalStatuses(app)).toEqual(["pending"]);

  await rm(crash);
  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toHaveLength(0);
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(false);
  expect(removalStatuses(app)).toEqual(["done"]);
});
