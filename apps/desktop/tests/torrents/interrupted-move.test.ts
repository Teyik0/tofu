import { expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import {
  appendFile,
  mkdir,
  readdir,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

import { defaultTorrentNetwork } from "../../src/api/modules/torrents/helpers/network-model";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import type { MoveControl } from "../helpers/interrupted-move";
import {
  advanceClock,
  commitDurability,
  controlMoves,
  defaultMove,
  interruptedDefaultMove,
  interruptedMove,
  moveServer,
  settledJournals,
} from "../helpers/interrupted-move";
import { forgetFolder, forgetMoveFolders, journalStatuses } from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { torrentFile } from "../helpers/torrent-files";
import { webhookReceiver } from "../helpers/webhook-receiver";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const filesystems: { controls: MoveControl[]; name: string }[] = [
  { controls: [], name: "with hard links" },
  { controls: ["copy"], name: "with copies" },
];

const names = async (folder: string) =>
  (await readdir(folder)).filter((name) => !name.endsWith(".parts"));

const stagingFolders = async (folder: string) =>
  (await readdir(folder)).filter((name) => name.startsWith(".tofu-move-"));

async function expectContent(path: string, bytes: Uint8Array) {
  expect(Buffer.compare(await Bun.file(path).bytes(), bytes)).toBe(0);
}

async function expectHeld({ client }: Server, { id }: Peer) {
  const torrent = await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ status }) => status !== "moving",
  );
  expect(torrent.status).toBe("error");
  expect(torrent.storageIssue?.kind).toBe("unfinished-operation");
}

async function moved({ client }: Server, { id }: Peer) {
  await waitFor(
    async () => success(await client.torrents({ id }).host.get()),
    (host) => host.finalPath === null,
  );
  return await waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding",
  );
}

async function repaired({ client }: Server, { id }: Peer) {
  return await waitFor(
    async () => await client.torrents({ id }).repair.post(),
    (result) => result.status !== 409,
  );
}

async function moving(
  app: Application,
  controls: MoveControl[],
  source: Peer,
  network?: typeof defaultTorrentNetwork,
) {
  await controlMoves(app, ["hold", ...controls]);
  const server = await app.start();
  const incomplete = join(app.directory, "incomplete");
  success(await server.client.settings.patch({ incompletePath: incomplete, network }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => (existsSync(app.downloadPath) ? await stagingFolders(app.downloadPath) : []),
    (staging) => staging.length === 1,
  );
  return {
    incomplete,
    original: join(incomplete, source.id, source.filename),
    server,
    target: join(app.downloadPath, source.filename),
  };
}

test.each(
  filesystems
    .flatMap(({ controls, name }) => [
      { controls: [...controls, "before-commit" as const], name: `${name} before its commit` },
      { controls: [...controls, "after-commit" as const], name: `${name} after its commit` },
    ])
    .concat({ controls: ["copy", "reserved"], name: "while its name is reserved" }),
)(
  "a move interrupted $name leaves one complete file",
  async ({ controls }) => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    const { incomplete, library, original, target } = await interruptedMove(app, source, controls);
    expect(journalStatuses(app.directory)).toEqual(["pending"]);
    const server = await app.start();
    await moved(server, source);
    await expectContent(target, source.bytes);
    expect(existsSync(original)).toBe(false);
    expect(await readdir(incomplete)).toEqual([]);
    expect(await names(library)).toEqual([source.filename]);
    expect(statSync(target).nlink).toBe(1);
    expect(journalStatuses(app.directory)).not.toContain("pending");
    expectBytes(
      await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
      source.bytes,
    );
  },
  60_000,
);

test.each(filesystems)(
  "a rollback $name keeps the only copy when the original is missing",
  async ({ controls }) => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    const { library, original, target } = await interruptedMove(app, source, [
      ...controls,
      "before-commit",
    ]);
    await rename(original, `${original}.away`);
    let server = await app.start();
    await expectHeld(server, source);
    await expectContent(target, source.bytes);
    const [staging] = await stagingFolders(library);
    expect(journalStatuses(app.directory)).toEqual(["pending"]);
    await server.stop();
    await rm(join(library, String(staging)), { recursive: true });
    server = await app.start();
    await expectHeld(server, source);
    await expectContent(target, source.bytes);
    expect(journalStatuses(app.directory)).toEqual(["pending"]);

    await rename(`${original}.away`, original);
    success(await repaired(server, source));
    await moved(server, source);
    await expectContent(target, source.bytes);
    expect(await names(library)).toEqual([source.filename]);
    expect(journalStatuses(app.directory)).toEqual(["failed", "done"]);
  },
  60_000,
);

test.each(filesystems)(
  "a rollback $name keeps every copy when another file of the same size took the original's place",
  async ({ controls }) => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    const { original, target } = await interruptedMove(app, source, [...controls, "before-commit"]);
    const other = new Uint8Array(source.bytes.length).fill(9);
    await rm(original);
    await Bun.write(original, other);
    const server = await app.start();
    await expectHeld(server, source);
    await expectContent(target, source.bytes);
    await expectContent(original, other);

    const torrent = server.client.torrents({ id: source.id });
    expect((await torrent.delete({ deleteFiles: true })).status).toBe(409);
    success(await torrent.delete({ deleteFiles: false }));
    await expectContent(target, source.bytes);
    await expectContent(original, other);
    expect(journalStatuses(app.directory)).toEqual(["failed"]);
  },
  60_000,
);

test("a committed move keeps its staged copy while the final file is missing or different", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { library, original, target } = await interruptedMove(app, source, ["after-commit"]);
  await rm(original);
  await rename(target, `${target}.away`);
  await Bun.write(target, new Uint8Array(source.bytes.length).fill(9));
  const server = await app.start();
  await expectHeld(server, source);
  const [staging] = await stagingFolders(library);
  const [staged] = await readdir(join(library, String(staging)));
  await expectContent(join(library, String(staging), String(staged)), source.bytes);

  await rm(target);
  await rename(`${target}.away`, target);
  success(await repaired(server, source));
  await moved(server, source);
  await expectContent(target, source.bytes);
  expect(statSync(target).nlink).toBe(1);
  expect(await names(library)).toEqual([source.filename]);
  expect(journalStatuses(app.directory)).toEqual(["done"]);
}, 60_000);

test("a copy damaged after the commit never replaces the original", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { original, target } = await interruptedMove(app, source, ["copy", "after-commit"]);
  const { atime, ino, mtime } = statSync(target);
  await writeFile(target, new Uint8Array(source.bytes.length), { flag: "r+" });
  await utimes(target, atime, mtime);
  expect(statSync(target).ino).toBe(ino);
  const server = await app.start();
  await expectHeld(server, source);
  await expectContent(original, source.bytes);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);
}, 60_000);

const inspected = async ({ client }: Server, { id }: Peer) =>
  await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ status }) => status === "seeding" || status === "error",
  );

test.each(filesystems)(
  "a torrent moves elsewhere $name while the drive of its interrupted move is away",
  async ({ controls }) => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    let server = await app.start();
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    await inspected(server, source);
    const first = join(app.directory, "first");
    const second = join(app.directory, "second");
    await controlMoves(app, [...controls, "before-commit"]);
    await Promise.allSettled([defaultMove(server.client, first), server.child.exited]);
    await server.stop();
    await controlMoves(app, []);
    const original = join(app.downloadPath, source.filename);
    await expectContent(join(first, source.filename), source.bytes);

    await rename(first, `${first}-away`);
    server = await app.start();
    await moved(server, source);
    success(await defaultMove(server.client, second));
    await expectContent(join(second, source.filename), source.bytes);
    expect(existsSync(original)).toBe(false);
    expect(journalStatuses(app.directory)).toEqual(["pending", "done"]);
    await moved(server, source);

    await rename(`${first}-away`, first);
    await settledJournals(app);
    expect(await names(first)).toEqual([]);
    await expectContent(join(second, source.filename), source.bytes);
    expect((await inspected(server, source)).status).toBe("seeding");
    expect(journalStatuses(app.directory)).toEqual(["failed", "done"]);
  },
  60_000,
);

test.each([
  { name: "a current journal", withFolders: true },
  { name: "a journal from 0.6.0", withFolders: false },
])(
  "a download goes on while its target drive is away and after it returns, with $name",
  async ({ withFolders }) => {
    await using source = await peer(2 * 1024 * 1024);
    await using app = await application({ entry: moveServer });
    let server = await app.start();
    success(await server.client.settings.patch({ downloadLimit: 256 * 1024 }));
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      ({ downloaded, progress }) => (downloaded ?? 0) > 0 && (progress ?? 1) < 1,
    );
    const target = join(app.directory, "drive");
    await controlMoves(app, ["copy", "before-commit"]);
    await Promise.allSettled([defaultMove(server.client, target), server.child.exited]);
    await server.stop();
    await controlMoves(app, []);
    if (!withFolders) {
      forgetMoveFolders(app.directory);
    }

    await rename(target, `${target}-away`);
    server = await app.start();
    success(await server.client.settings.patch({ downloadLimit: 0 }));
    expect((await inspected(server, source)).status).toBe("seeding");
    await advanceClock(app, 2);
    await Bun.sleep(3000);
    expect(journalStatuses(app.directory)).toEqual(["pending"]);

    await rename(`${target}-away`, target);
    expect(await settledJournals(app)).toEqual(["failed"]);
    expect(await names(target)).toEqual([]);
    expect((await inspected(server, source)).status).toBe("seeding");
    await expectContent(join(app.downloadPath, source.filename), source.bytes);
  },
  60_000,
);

test("a copy on a returned drive stays when another torrent lists it through a link", async () => {
  await using source = await peer();
  const other = await torrentFile(source.filename);
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await inspected(server, source);
  const drive = join(app.directory, "drive");
  const linked = join(app.directory, "linked");
  await symlink(app.directory, linked, "junction");
  success(
    await server.client.torrents.file.post({
      downloadPath: join(linked, "drive"),
      file: other.file,
      paused: "true",
    }),
  );
  await interruptedDefaultMove(app, server, drive, ["copy", "before-commit"]);
  forgetFolder(app.directory, other.id);

  await rename(drive, `${drive}-away`);
  server = await app.start();
  await moved(server, source);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);

  await rename(`${drive}-away`, drive);
  expect(await settledJournals(app)).toEqual(["failed"]);
  expect(await names(drive)).toEqual([source.filename]);
  await expectContent(join(drive, source.filename), source.bytes);
  await expectContent(join(app.downloadPath, source.filename), source.bytes);
}, 60_000);

test("a copy on a returned drive stays when the link of another torrent leads there since", async () => {
  await using source = await peer();
  const [other, any] = await Promise.all([torrentFile(source.filename), torrentFile("Any.mkv")]);
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await inspected(server, source);
  const drive = join(app.directory, "drive");
  const linked = join(app.directory, "linked");
  const elsewhere = join(app.directory, "elsewhere");
  await mkdir(join(elsewhere, "drive"), { recursive: true });
  await symlink(elsewhere, linked, "junction");
  const list = async (downloadPath: string, file: File) =>
    success(await server.client.torrents.file.post({ downloadPath, file, paused: "true" }));
  await list(join(linked, "drive"), other.file);
  await interruptedDefaultMove(app, server, drive, ["copy", "before-commit"]);

  await rename(drive, `${drive}-away`);
  server = await app.start();
  await moved(server, source);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);
  await rename(linked, `${linked}-before`);
  await symlink(app.directory, linked, "junction");
  await list(join(app.directory, "any"), any.file);

  await rename(`${drive}-away`, drive);
  expect(await settledJournals(app)).toEqual(["failed"]);
  expect(await names(drive)).toEqual([source.filename]);
  await expectContent(join(drive, source.filename), source.bytes);
  await expectContent(join(app.downloadPath, source.filename), source.bytes);
}, 60_000);

test("copies stay on a returned drive while the torrent has lost its original", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await inspected(server, source);
  const library = join(app.directory, "library");
  await controlMoves(app, ["copy", "before-commit"]);
  await Promise.allSettled([defaultMove(server.client, library), server.child.exited]);
  await server.stop();
  await controlMoves(app, []);
  const original = join(app.downloadPath, source.filename);
  await rename(library, `${library}-away`);
  server = await app.start();
  await moved(server, source);
  await server.stop();
  await rename(original, `${original}.away`);
  await rename(`${library}-away`, library);
  server = await app.start();
  expect((await inspected(server, source)).storageIssue?.kind).toBe("missing-files");
  await Bun.sleep(1000);
  await expectContent(join(library, source.filename), source.bytes);
  expect(journalStatuses(app.directory)).toEqual(["pending"]);

  await rename(`${original}.away`, original);
  success(await repaired(server, source));
  expect(await settledJournals(app)).toEqual(["failed"]);
  expect(await names(library)).toEqual([]);
  await expectContent(original, source.bytes);
}, 60_000);

test.each(filesystems)(
  "a committed move $name finishes when its old folder is gone, and leaves the old copy alone",
  async ({ controls }) => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    const { incomplete, library, original, target } = await interruptedMove(app, source, [
      ...controls,
      "after-commit",
    ]);
    await rename(incomplete, `${incomplete}-away`);
    await mkdir(join(incomplete, source.id), { recursive: true });
    await Bun.write(original, "Another file of the user");
    const server = await app.start();
    await moved(server, source);
    await expectContent(target, source.bytes);
    expect(await names(library)).toEqual([source.filename]);
    expect(await Bun.file(original).text()).toBe("Another file of the user");
    expect(await names(join(`${incomplete}-away`, source.id))).toEqual([source.filename]);
    expect(journalStatuses(app.directory)).toEqual(["done"]);
  },
  60_000,
);

test("an interrupted move without its original or any copy lets the torrent be repaired", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { library, original, target } = await interruptedMove(app, source, [
    "copy",
    "before-commit",
  ]);
  await rm(original);
  await rm(library, { recursive: true });
  await mkdir(library);
  forgetMoveFolders(app.directory);
  const server = await app.start();
  expect((await inspected(server, source)).storageIssue?.kind).toBe("missing-files");
  expect(journalStatuses(app.directory)).toEqual(["failed"]);
  success(await repaired(server, source));
  await moved(server, source);
  await expectContent(target, source.bytes);
}, 60_000);

test("a crash after deleting an unfinished torrent and its files does not bring it back", async () => {
  await using source = await peer(2 * 1024 * 1024);
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  const incompletePath = join(app.directory, "incomplete");
  success(await server.client.settings.patch({ downloadLimit: 256 * 1024, incompletePath }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ downloaded }) => (downloaded ?? 0) > 0,
  );
  await controlMoves(app, ["prune"]);
  await Promise.allSettled([
    server.client
      .torrents({ id: source.id })
      .delete({ deleteFiles: true }, { headers: { "idempotency-key": "crashed" } }),
    server.child.exited,
  ]);
  await server.stop();
  await controlMoves(app, []);
  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toEqual([]);
}, 60_000);

test.skipIf(process.platform !== "darwin").each(filesystems)(
  "a move $name empties the drive caches before its commit allows deleting an original",
  async ({ controls }) => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    await interruptedMove(app, source, [...controls, "after-commit"]);
    expect(await commitDurability(app)).toEqual({ database: 1, drive: true, synchronous: 2 });
  },
  60_000,
);

test.each([
  { changed: false, copies: "and its copies there are deleted" },
  { changed: true, copies: "and a parts file with other data stays there" },
])(
  "a finished download moves to its new final folder while the previous one is away, $copies",
  async ({ changed }) => {
    await using source = await peer();
    await using app = await application({ entry: moveServer });
    const { destination, library, original, target } = await interruptedMove(app, source, [
      "before-commit",
    ]);
    await rename(library, `${library}-away`);
    await Bun.write(library, "Not a folder while the drive is away");
    let server = await app.start();
    const elsewhere = join(app.directory, "elsewhere");
    success(
      await waitFor(
        async () =>
          await server.client
            .destinations({ id: destination.id })
            .put({ downloadPath: elsewhere, moveFiles: true, name: "Library" }),
        (saved) => saved.status !== 409,
      ),
    );
    await moved(server, source);
    expect(existsSync(original)).toBe(false);
    await expectContent(join(elsewhere, source.filename), source.bytes);
    await server.stop();
    await rm(library);
    await rename(`${library}-away`, library);
    const partsFiles = (await readdir(library, { recursive: true }))
      .filter((name) => changed && name.endsWith(".parts"))
      .map((name) => join(library, name));
    await Promise.all(partsFiles.map((path) => appendFile(path, "Data of another moment")));
    server = await app.start();
    await moved(server, source);
    await settledJournals(app);
    await expectContent(join(elsewhere, source.filename), source.bytes);
    expect(existsSync(target)).toBe(false);
    if (changed) {
      expect(partsFiles).not.toEqual([]);
      expect(partsFiles.filter((path) => !existsSync(path))).toEqual([]);
    } else {
      expect(await names(library)).toEqual([]);
    }
  },
  60_000,
);

test.each(filesystems)(
  "quitting during a move $name announces the download once, after the restart",
  async ({ controls }) => {
    await using source = await peer();
    await using receiver = webhookReceiver();
    await using app = await application({ entry: moveServer });
    const { server: first, target } = await moving(app, controls, source);
    success(await first.client["completion-webhook"].put({ url: receiver.url }));
    const stopping = first.stop();
    await Bun.sleep(1000);
    await controlMoves(app, controls);
    await stopping;
    expect(receiver.state.deliveries).toHaveLength(0);

    const server = await app.start();
    await moved(server, source);
    await waitFor(
      () => receiver.state.deliveries.length,
      (count) => count === 1,
    );
    expect(receiver.state.deliveries[0]?.body).toMatchObject({
      torrent: { contentPath: target, infoHash: source.id, pendingMoveTo: null },
    });
    await expectContent(target, source.bytes);
    await Bun.sleep(2500);
    expect(receiver.state.deliveries).toHaveLength(1);
  },
  60_000,
);

test("removing a torrent during its automatic move is refused and never runs again by itself", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const { original, server: first, target } = await moving(app, ["copy"], source);
  const remove = async ({ client }: Server, key: string) =>
    await client
      .torrents({ id: source.id })
      .delete({ deleteFiles: true }, { headers: { "idempotency-key": key } });
  expect((await remove(first, "during-the-move")).status).toBe(409);
  await controlMoves(app, []);
  await moved(first, source);
  await expectContent(target, source.bytes);
  expect(existsSync(original)).toBe(false);
  await first.stop();

  const server = await app.start();
  await moved(server, source);
  await expectContent(target, source.bytes);
  success(await remove(server, "after-the-move"));
  expect(existsSync(target)).toBe(false);
}, 60_000);

test("a finished download moves while the network is down, and reconnecting does not interrupt it", async () => {
  await using source = await peer();
  await using app = await application({ entry: moveServer });
  const {
    original,
    server: online,
    target,
  } = await moving(app, ["copy"], source, {
    ...defaultTorrentNetwork,
    bindInterface: "tofu-test-interface",
    dht: false,
    lsd: false,
    natPmp: false,
    natUpnp: false,
  });
  const stopping = online.stop();
  await Bun.sleep(1000);
  await controlMoves(app, ["copy"]);
  await stopping;
  await expectContent(original, source.bytes);
  expect(existsSync(target)).toBe(false);
  expect(journalStatuses(app.directory)).toEqual(["failed"]);

  await Bun.write(join(app.directory, "state", "binding-unavailable"), "unavailable");
  await controlMoves(app, ["hold", "copy"]);
  const { client } = await app.start();
  await waitFor(
    async () => await stagingFolders(app.downloadPath),
    (staging) => staging.length === 1,
  );
  await Bun.sleep(7000);
  await controlMoves(app, ["copy"]);
  await waitFor(
    () => journalStatuses(app.directory),
    (statuses) => statuses.at(-1) === "done",
  );
  expect(success(await client.torrents({ id: source.id }).host.get()).finalPath).toBeNull();
  expect(success(await client.host.get()).session.networkError).not.toBeNull();
  await expectContent(target, source.bytes);
  expect(existsSync(original)).toBe(false);
  expect(journalStatuses(app.directory)).toEqual(["failed", "done"]);
}, 60_000);
