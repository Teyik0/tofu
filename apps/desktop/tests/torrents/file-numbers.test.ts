import { expect, test } from "bun:test";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { openDatabase } from "../helpers/database";
import { interruptedMove } from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { swapFolders, twinFiles, twinFolders } from "../helpers/twin-folders";

type Server = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const windows = process.platform === "win32";
const digits = /^\d+$/u;
const strangerText = "Another file of the user";

function storedEntry(directory: string, id: string) {
  using database = openDatabase(directory);
  const row = database
    .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
    .get(id);
  return JSON.parse(row?.value ?? "{}") as Pick<StoredEntry, "storageClaimed" | "storageRoot">;
}

async function addStarted({ client }: Server, source: Peer, directory: string, folder: string) {
  success(
    await client.torrents.file.post({
      downloadPath: folder,
      file: new File([new Uint8Array(source.torrentFile)], "source.torrent"),
      paused: "false",
    }),
  );
  await waitFor(
    () => storedEntry(directory, source.id),
    ({ storageClaimed }) => storageClaimed === true,
  );
  success(await client.torrents({ id: source.id }).pause.post());
}

async function settled({ client }: Server, id: string) {
  return await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ error, status, storageIssue }) =>
      error !== null || storageIssue !== null || status === "seeding",
  );
}

async function download(server: Server, { id, magnet }: Peer) {
  await server.client.torrents({ id }).resume.post();
  const address = new URL(magnet).searchParams.get("x.pe") ?? "missing";
  await server.client.torrents({ id }).peers.post({ peer: address });
  return await settled(server, id);
}

test("a folder is refused when only its exact number differs from the recorded one", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  await addStarted(server, source, app.directory, app.downloadPath);
  await server.stop();
  {
    using database = openDatabase(app.directory);
    database
      .query(
        "UPDATE torrents SET value = json_set(value, '$.storageRoot.exactIno', '1') WHERE id = ?",
      )
      .run(source.id);
  }
  const file = join(app.downloadPath, source.filename);
  await Bun.write(file, strangerText);
  server = await app.start();
  const removed = await server.client.torrents({ id: source.id }).delete({ deleteFiles: true });
  expect(await Bun.file(file).exists()).toBe(true);
  expect(removed.status).toBe(409);
});

test.skipIf(!windows)(
  "removing a torrent with its files spares another folder whose number rounds to the same value",
  async () => {
    await using source = await peer();
    await using app = await application();
    const { recorded, stranger } = await twinFolders(app.directory);
    let server = await app.start();
    await addStarted(server, source, app.directory, recorded);
    await server.stop();
    await Bun.write(join(stranger, source.filename), strangerText);
    await swapFolders(recorded, stranger);
    server = await app.start();
    const removed = await server.client.torrents({ id: source.id }).delete({ deleteFiles: true });
    expect(await Bun.file(join(recorded, source.filename)).exists()).toBe(true);
    expect(removed.status).toBe(409);
  },
  120_000,
);

test.skipIf(!windows)(
  "a download never writes in another folder whose number rounds to the same value",
  async () => {
    await using source = await peer();
    await using app = await application();
    const { recorded, stranger } = await twinFolders(app.directory);
    let server = await app.start();
    await addStarted(server, source, app.directory, recorded);
    await server.stop();
    await Bun.write(join(stranger, source.filename), strangerText);
    await swapFolders(recorded, stranger);
    server = await app.start();
    const { storageIssue } = await download(server, source);
    expect(await Bun.file(join(recorded, source.filename)).text()).toBe(strangerText);
    expect(storageIssue).toMatchObject({ kind: "storage-unavailable" });
  },
  120_000,
);

test.skipIf(!windows)(
  "a torrent recorded with rounded numbers keeps its folder and records the exact numbers",
  async () => {
    await using source = await peer();
    await using app = await application();
    const { recorded } = await twinFolders(app.directory);
    let server = await app.start();
    await addStarted(server, source, app.directory, recorded);
    expect((await download(server, source)).status).toBe("seeding");
    success(await server.client.torrents({ id: source.id }).pause.post());
    await server.stop();
    const saved = storedEntry(app.directory, source.id).storageRoot;
    expect(saved?.exactIno).toMatch(digits);
    expect(Number(saved?.exactIno)).toBe(saved?.ino ?? 0);
    {
      using database = openDatabase(app.directory);
      database
        .query(
          `UPDATE torrents SET value = json_remove(value,
            '$.storageRoot.exactIno', '$.storageFiles[0].exactIno') WHERE id = ?`,
        )
        .run(source.id);
    }
    server = await app.start();
    const rewritten = await waitFor(
      () => storedEntry(app.directory, source.id).storageRoot,
      (root) => root?.exactIno !== undefined,
    );
    expect(rewritten).toEqual(saved ?? null);
    success(await server.client.torrents({ id: source.id }).resume.post());
    expect(await settled(server, source.id)).toMatchObject({
      error: null,
      status: "seeding",
      storageIssue: null,
    });
    success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: true }));
    expect(await Bun.file(join(recorded, source.filename)).exists()).toBe(false);
  },
  120_000,
);

test.skipIf(!windows)(
  "two torrents with the same file name keep their own folder when its number rounds to the same value",
  async () => {
    await using source = await peer();
    await using other = await peer();
    await using app = await application();
    const { recorded, stranger } = await twinFolders(app.directory);
    const server = await app.start();
    await addStarted(server, source, app.directory, recorded);
    await addStarted(server, other, app.directory, stranger);
    expect(await download(server, source)).toMatchObject({ error: null, status: "seeding" });
    expect(await download(server, other)).toMatchObject({ error: null, status: "seeding" });
    success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: true }));
    expect(await Bun.file(join(recorded, source.filename)).exists()).toBe(false);
    expect(await Bun.file(join(stranger, other.filename)).exists()).toBe(true);
    expect(await settled(server, other.id)).toMatchObject({ error: null, status: "seeding" });
  },
  120_000,
);

test.skipIf(!windows).each([
  { committed: false, name: "before its commit" },
  { committed: true, name: "after its commit" },
])(
  "a move interrupted $name never takes another file for its own copy",
  async ({ committed }) => {
    await using source = await peer();
    await using app = await application();
    let server = await app.start();
    await addStarted(server, source, app.directory, app.downloadPath);
    expect((await download(server, source)).status).toBe("seeding");
    await server.stop();
    const [moved] = await interruptedMove(app.directory, [source.id], committed);
    if (!moved) {
      throw new Error("The move must relocate the torrent");
    }
    await Promise.all([rm(moved.staged), rm(moved.target)]);
    const { recorded, stranger } = await twinFiles(app.directory);
    await writeFile(recorded, source.bytes);
    await writeFile(stranger, strangerText);
    await rename(recorded, moved.staged);
    await rename(stranger, moved.target);
    server = await app.start();
    await settled(server, source.id);
    expect(await Bun.file(moved.target).exists()).toBe(true);
    expect(await Bun.file(moved.target).text()).toBe(strangerText);
    expect(await Bun.file(moved.source).bytes()).toEqual(new Uint8Array(source.bytes));
  },
  120_000,
);
