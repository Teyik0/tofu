import { expect, test } from "bun:test";
import { link as hardLink, mkdir, rename, rm, stat, symlink, truncate } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { interruptedDetach, interruptedMove, journalStatuses } from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { provisionalReuse } from "../helpers/reuse-recovery";
import { reuseTorrent } from "../helpers/reuse-torrent";
import { torrentFile } from "../helpers/torrent-files";

type Peer = Awaited<ReturnType<typeof peer>>;
type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

function settled(client: Client, id: string) {
  return waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) =>
      torrent.error !== null || torrent.storageIssue !== null || torrent.status === "seeding",
  );
}

test("a torrent downloads into a folder that is a symbolic link and keeps the chosen path", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  const real = join(app.directory, "real");
  const link = join(app.directory, "link");
  await mkdir(real);
  await symlink(real, link, "junction");
  success(
    await server.client.torrents.post({ downloadPath: link, paused: false, source: source.magnet }),
  );
  expect(await settled(server.client, source.id)).toMatchObject({ error: null, status: "seeding" });
  await server.stop();
  server = await app.start();
  expect(await settled(server.client, source.id)).toMatchObject({ error: null, status: "seeding" });
  const file = join(real, source.filename);
  expect(await Bun.file(file).bytes()).toEqual(new Uint8Array(source.bytes));
  expect(success(await server.client.torrents({ id: source.id }).host.get()).savePath).toBe(link);
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: true }));
  expect(await Bun.file(file).exists()).toBe(false);
}, 60_000);

test("a linked folder that leads somewhere else is never followed", async () => {
  const torrent = await torrentFile("Linked.mkv");
  await using app = await application();
  let server = await app.start();
  const real = join(app.directory, "real");
  const elsewhere = join(app.directory, "elsewhere");
  const link = join(app.directory, "link");
  const replaced = new Uint8Array(torrent.bytes).fill(1);
  await Bun.write(join(real, torrent.name), torrent.bytes);
  await Bun.write(join(elsewhere, torrent.name), replaced);
  await symlink(real, link, "junction");
  success(await server.client.torrents.file.post({ file: torrent.file, paused: "true" }));
  success(await server.client.torrents({ id: torrent.id }).locate.post({ downloadPath: link }));
  success(await server.client.torrents({ id: torrent.id }).resume.post());
  expect((await settled(server.client, torrent.id)).status).toBe("seeding");
  await server.stop();
  await rm(link);
  await symlink(elsewhere, link, "junction");
  server = await app.start();
  expect((await settled(server.client, torrent.id)).storageIssue).toMatchObject({
    kind: "storage-unavailable",
  });
  const deleted = await server.client.torrents({ id: torrent.id }).delete({ deleteFiles: true });
  expect(deleted.status).toBe(409);
  expect(await Bun.file(join(elsewhere, torrent.name)).bytes()).toEqual(replaced);
  expect(await Bun.file(join(real, torrent.name)).bytes()).toEqual(new Uint8Array(torrent.bytes));
}, 60_000);

test("a download folder that cannot be used is refused with its reason", async () => {
  const torrent = await torrentFile("Linked.mkv");
  await using app = await application();
  const { client } = await app.start();
  const link = join(app.directory, "link");
  const file = join(app.directory, "file");
  await symlink(join(app.directory, "missing"), link, "junction");
  await Bun.write(file, "not a folder");
  for (const downloadPath of [link, file, join(file, "below")]) {
    // biome-ignore lint/performance/noAwaitInLoops: The same torrent is offered to one folder at a time.
    const added = await client.torrents.file.post({
      downloadPath,
      file: torrent.file,
      paused: "true",
    });
    expect(added.error).toMatchObject({ status: 409, value: { detail: expect.any(String) } });
  }
  success(await client.torrents.file.post({ file: torrent.file, paused: "true" }));
  const located = await client.torrents({ id: torrent.id }).locate.post({ downloadPath: link });
  expect(located.status).toBe(409);
});

async function seedingInLink(app: Awaited<ReturnType<typeof application>>, source: Peer) {
  const { client } = await app.start();
  const real = join(app.directory, "real");
  await mkdir(real);
  await symlink(real, join(app.directory, "link"), "junction");
  success(
    await client.torrents.post({
      downloadPath: join(app.directory, "link"),
      paused: false,
      source: source.magnet,
    }),
  );
  expect((await settled(client, source.id)).status).toBe("seeding");
  return { client, file: join(real, source.filename) };
}

test("repairing a shared torrent of a linked folder separates its data", async () => {
  await using source = await peer();
  await using app = await application();
  const { client, file } = await seedingInLink(app, source);
  const torrent = client.torrents({ id: source.id });
  const other = join(app.directory, "other.mkv");
  success(await torrent.pause.post());
  await hardLink(file, other);
  success(await torrent.resume.post());
  await waitFor(
    async () => success(await torrent.get()),
    ({ sharedData, status }) => sharedData && status === "seeding",
  );
  success(await torrent.pause.post());
  await truncate(file, source.bytes.length / 2);
  success(await torrent.repair.post());
  success(await torrent.resume.post());
  const repaired = await waitFor(
    async () => success(await torrent.get()),
    ({ status }) => status === "seeding",
  );
  expect(repaired).toMatchObject({ error: null, sharedData: false, storageIssue: null });
  expect(await Bun.file(file).exists()).toBe(false);
  expect((await stat(other)).size).toBe(source.bytes.length / 2);
}, 60_000);

test("a torrent of a linked folder can be the source of a shared copy", async () => {
  await using source = await peer();
  await using app = await application();
  const { client, file } = await seedingInLink(app, source);
  const target = await reuseTorrent(app.directory, [{ bytes: source.bytes, path: "other.mkv" }]);
  success(
    await client.torrents.reuse.post({
      destinationId: "default",
      files: [{ index: 0, sourcePath: source.filename }],
      operationId: crypto.randomUUID(),
      paused: false,
      sourceId: source.id,
      torrent: target.torrent,
    }),
  );
  expect((await settled(client, target.id)).status).toBe("seeding");
  const { files, savePath } = success(await client.torrents({ id: target.id }).host.get());
  const [copy, original] = await Promise.all([
    stat(join(savePath, files[0]?.path ?? "missing")),
    stat(file),
  ]);
  expect(copy.ino).toBe(original.ino);
}, 60_000);

test.each([
  {
    interrupt: async (directory: string, id: string) => {
      const [file] = await interruptedMove(directory, [id], false);
      return file?.target ?? "";
    },
    operation: "move",
  },
  {
    interrupt: async (directory: string, _id: string, original: string) => {
      const { linked } = await provisionalReuse(
        directory,
        original,
        "Other release/file.bin",
        "b".repeat(40),
      );
      return linked;
    },
    operation: "shared copy",
  },
  {
    interrupt: async (directory: string, id: string) => {
      const { target } = await interruptedDetach(directory, id, { committed: false });
      return target;
    },
    operation: "separation",
  },
])(
  "an interrupted $operation waits for the drive that its linked folder leads to",
  async ({ interrupt }) => {
    await using source = await peer();
    await using app = await application();
    const drive = join(app.directory, "drive");
    const unplugged = join(app.directory, "unplugged");
    for (const folder of ["downloads", "moved"]) {
      // biome-ignore lint/performance/noAwaitInLoops: Each link needs its folder.
      await mkdir(join(drive, folder), { recursive: true });
      await symlink(join(drive, folder), join(app.directory, folder), "junction");
    }
    let server = await app.start();
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    expect((await settled(server.client, source.id)).status).toBe("seeding");
    await server.stop();
    const original = join(app.downloadPath, source.filename);
    const copy = await interrupt(app.directory, source.id, original);
    expect(await Bun.file(copy).exists()).toBe(true);

    await rename(drive, unplugged);
    server = await app.start();
    expect(journalStatuses(app.directory)).toEqual(["pending"]);
    await server.stop();

    await rename(unplugged, drive);
    await app.start();
    expect(journalStatuses(app.directory)).toEqual(["failed"]);
    expect(await Bun.file(copy).exists()).toBe(false);
    expect(await Bun.file(original).bytes()).toEqual(new Uint8Array(source.bytes));
  },
  60_000,
);
