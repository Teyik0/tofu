import { expect, test } from "bun:test";
import { link, utimes } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { requestPiece } from "../helpers/piece-request";
import { waitFor } from "../helpers/poll";
import {
  damageFile,
  damageSilently,
  forgetVerification,
  verifiedRecords,
} from "../helpers/storage";

const pieceLength = 16_384;

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Source = Awaited<ReturnType<typeof peer>>;

async function reaches(server: Server, id: string, status: string) {
  return await waitFor(
    async () => success(await server.client.torrents({ id }).get()),
    (torrent) => torrent.status === status,
  );
}

async function recorded(directory: string, id: string) {
  await waitFor(
    () => Promise.resolve(verifiedRecords(directory, id)),
    (files) => files.length > 0 && files.every(Boolean),
  );
}

async function downloaded(app: Application, source: Source) {
  const server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await reaches(server, source.id, "seeding");
  await recorded(app.directory, source.id);
  await server.stop();
  return join(app.downloadPath, source.filename);
}

test("a restart seeds verified data at once, never uploads a piece damaged since, and Verify finds it", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application();
  const path = await downloaded(app, source);
  await damageSilently(app.directory, source.id, { path, position: 3 * pieceLength + 1 });
  const seed = await app.start();
  expect((await reaches(seed, source.id, "seeding")).error).toBeNull();
  const { port } = success(await seed.client.host.get()).session;
  expect(await requestPiece(port, source.id, { index: 0, length: pieceLength })).toEqual(
    new Uint8Array(source.bytes.subarray(0, pieceLength)),
  );
  expect(await requestPiece(port, source.id, { index: 3, length: pieceLength })).toBeNull();

  await using other = await application();
  const { client } = await other.start();
  const file = new File([new Uint8Array(source.torrentFile)], "source.torrent");
  success(await client.torrents.file.post({ file, paused: "false" }));
  success(await client.torrents({ id: source.id }).peers.post({ peer: `127.0.0.1:${port}` }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.downloaded === 3 * pieceLength,
  );
  await Bun.sleep(3000);
  expect(success(await client.torrents({ id: source.id }).get())).toMatchObject({
    downloaded: 3 * pieceLength,
  });

  await seed.client.torrents({ id: source.id }).verify.post();
  expect(success(await seed.client.torrents({ id: source.id }).host.get())).toMatchObject({
    storageIssue: { paths: [source.filename] },
  });
}, 60_000);

test("a download moved to its final folder is recorded there and not read again at the next start", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application();
  let server = await app.start();
  const incompletePath = join(app.directory, "incomplete");
  success(await server.client.settings.patch({ incompletePath }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).host.get()),
    ({ finalPath, savePath }) => finalPath === null && savePath === app.downloadPath,
  );
  await reaches(server, source.id, "seeding");
  await recorded(app.directory, source.id);
  await server.stop();

  const path = join(app.downloadPath, source.filename);
  await damageSilently(app.directory, source.id, { path, position: 1 });
  server = await app.start();
  expect((await reaches(server, source.id, "seeding")).error).toBeNull();
  expect(verifiedRecords(app.directory, source.id)).toEqual([true]);
});

test("data that was never recorded as verified is read again before it is seeded", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application();
  const path = await downloaded(app, source);
  forgetVerification(app.directory, source.id);
  let server = await app.start();
  await reaches(server, source.id, "seeding");
  await recorded(app.directory, source.id);
  await server.stop();

  forgetVerification(app.directory, source.id);
  await damageSilently(app.directory, source.id, { path, position: 1 });
  server = await app.start();
  const failed = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.error !== null,
  );
  expect(failed.status).not.toBe("seeding");
  expect(verifiedRecords(app.directory, source.id)).toEqual([false]);
});

test("a completed file changed while Tofu was closed is reported and not seeded", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application();
  const path = await downloaded(app, source);
  await damageFile(path, 1);
  const later = new Date(Date.now() + 10_000);
  await utimes(path, later, later);
  const server = await app.start();
  const blocked = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.storageIssue !== null,
  );
  expect(blocked.storageIssue).toMatchObject({ kind: "modified-files" });
  expect(blocked.status).not.toBe("seeding");
});

test("incomplete shared data still fails its check after a restart", async () => {
  await using source = await peer(512 * 1024);
  await using app = await application();
  let server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 128 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) > 0 && (torrent.progress ?? 1) < 1,
  );
  success(await server.client.torrents({ id: source.id }).pause.post({}));
  await server.stop();
  await link(join(app.downloadPath, source.filename), join(app.directory, "shared.mkv"));
  server = await app.start();
  success(await server.client.torrents({ id: source.id }).resume.post({}));
  const failed = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.error !== null,
  );
  expect(failed.status).not.toBe("seeding");
  expect(failed.progress).toBeLessThan(1);
});
