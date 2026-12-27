import { expect, test } from "bun:test";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { torrentFile } from "../helpers/torrent-files";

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
