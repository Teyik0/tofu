import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { infoOf, layersOf, versionedPeer } from "../helpers/hybrid-peer";
import { waitFor } from "../helpers/poll";
import { failHybrid, storedMetadata, storeMetadata } from "../helpers/storage";

type Server = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>;
type Source = Awaited<ReturnType<typeof versionedPeer>>;

const folder = {
  "a.bin": 40_000,
  "b/c.bin": 70_000,
  "d.bin": 16_384,
  "e.txt": 5,
  "z.bin": 100_000,
};
const v2Hash = /&xt=urn:btmh:[0-9a-f]+/u;
const v1Hash = /xt=urn:btih:[0-9a-f]+&/u;
const onlyV1Hash = ({ magnet }: Source) => magnet.replace(v2Hash, "");
const onlyV2Hash = ({ magnet }: Source) => magnet.replace(v1Hash, "");

async function add({ client }: Server, input: string | File) {
  return typeof input === "string"
    ? await client.torrents.post({ paused: false, source: input })
    : await client.torrents.file.post({ file: input, paused: "false" });
}

async function seeds({ client }: Server, id: string) {
  const torrent = await waitFor(
    async () => success(await client.torrents({ id }).get()),
    (current) => current.status === "seeding",
  );
  expect(torrent).toMatchObject({ error: null, progress: 1, storageIssue: null });
  return torrent;
}

async function expectFiles(root: string, files: Source["files"]) {
  for (const file of files) {
    // biome-ignore lint/performance/noAwaitInLoops: One file is compared at a time.
    expect(await Bun.file(join(root, file.path)).bytes()).toEqual(file.bytes);
  }
}

test.each([
  ["a .torrent file", folder, {}, ({ file }: Source) => file],
  ["a magnet link", folder, {}, ({ magnet }: Source) => magnet],
  ["a magnet link with only its v1 hash", folder, {}, onlyV1Hash],
  [
    "a .torrent file with a single file",
    { "Film.mkv": 100_000 },
    { single: true },
    ({ file }: Source) => file,
  ],
] as const)(
  "a hybrid torrent added from %s downloads, seeds, restarts, verifies, moves and is removed",
  async (_, sizes, options, input) => {
    await using source = await versionedPeer("hybrid", sizes, options);
    const { address, files, id, torrentFile } = source;
    await using app = await application();
    let server = await app.start();
    expect(success(await add(server, input(source)))).toEqual({ id });
    await server.client.torrents({ id }).peers.post({ peer: address });
    const torrent = await seeds(server, id);
    const { files: paths } = success(await server.client.torrents({ id }).host.get());
    expect(paths.map(({ path }) => path)).toEqual(files.map(({ path }) => path));
    expect(torrent.files.map(({ length }) => length)).toEqual(
      files.map(({ bytes }) => bytes.length),
    );
    expect(torrent.length).toBe(files.reduce((total, { bytes }) => total + bytes.length, 0));
    await expectFiles(app.downloadPath, files);

    await server.stop();
    const stored = storedMetadata(app.directory, id);
    expect(stored.indexOf(infoOf(torrentFile))).toBeGreaterThan(0);
    expect(stored.indexOf(layersOf(torrentFile).subarray(0, -1))).toBeGreaterThan(0);
    server = await app.start();
    await seeds(server, id);

    await using other = await application();
    const receiver = await other.start();
    success(await add(receiver, source.file));
    const { port } = success(await server.client.host.get()).session;
    success(await receiver.client.torrents({ id }).peers.post({ peer: `127.0.0.1:${port}` }));
    await seeds(receiver, id);
    await expectFiles(other.downloadPath, files);

    success(await server.client.torrents({ id }).verify.post());
    await seeds(server, id);
    const moved = join(app.directory, "moved");
    success(
      await server.client
        .destinations({ id: "default" })
        .put({ downloadPath: moved, moveFiles: true, name: "Moved" }),
    );
    await seeds(server, id);
    await expectFiles(moved, files);

    const last = files.at(-1);
    success(
      await server.client
        .torrents({ id })
        .rename.post({ name: "Renamed.bin", path: last?.path ?? "" }),
    );
    await server.stop();
    server = await app.start();
    await seeds(server, id);
    expectBytes(
      await server.client
        .torrents({ id })
        .files({ index: String(files.length - 1) })
        .content.get(),
      last?.bytes ?? new Uint8Array(),
    );
    success(await server.client.torrents({ id }).delete({ deleteFiles: true }));
    expect(files.filter(({ path }) => existsSync(join(moved, path)))).toEqual([]);
  },
  90_000,
);

test("a file skipped in a hybrid torrent is the only one left out", async () => {
  await using source = await versionedPeer("hybrid", folder);
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.file.post({ file: source.file, paused: "true" }));
  const torrent = client.torrents({ id: source.id });
  success(await torrent.files({ index: "2" }).put({ priority: "skip" }));
  success(await torrent.resume.post());
  success(await torrent.peers.post({ peer: source.address }));
  const progress = await waitFor(
    async () => success(await torrent.get()).files.map((file) => file.progress),
    (files) => files.filter((value) => value === 1).length >= 4,
  );
  expect(progress).toEqual([1, 1, 0, 1, 1]);
  await expectFiles(
    app.downloadPath,
    source.files.filter((_, index) => index !== 2),
  );
});

test("a hybrid torrent that an earlier version could not start begins after the update", async () => {
  await using source = await versionedPeer("hybrid", folder);
  await using app = await application();
  let server = await app.start();
  success(await add(server, source.file));
  await server.stop();
  failHybrid(app.directory, source.id);
  server = await app.start();
  const torrent = server.client.torrents({ id: source.id });
  await waitFor(
    () => torrent.peers.post({ peer: source.address }),
    ({ status }) => status === 200,
  );
  await seeds(server, source.id);
  expect(success(await torrent.host.get()).files.map(({ path }) => path)).toEqual(
    source.files.map(({ path }) => path),
  );
  await expectFiles(app.downloadPath, source.files);
});

test("a hybrid torrent stored without its piece layers gets them back from its peers", async () => {
  await using source = await versionedPeer("hybrid", folder);
  await using app = await application();
  let server = await app.start();
  success(await add(server, source.magnet));
  await seeds(server, source.id);
  await server.stop();
  const layers = layersOf(source.torrentFile).subarray(0, -1);
  const complete = storedMetadata(app.directory, source.id);
  const start = complete.indexOf(layers);
  storeMetadata(
    app.directory,
    source.id,
    Buffer.concat([complete.subarray(0, start), complete.subarray(start + layers.length)]),
  );
  server = await app.start();
  await seeds(server, source.id);
  await server.stop();
  expect(storedMetadata(app.directory, source.id)).toEqual(complete);
  await expectFiles(app.downloadPath, source.files);
});

test.each([
  ["file", ({ file }: Source) => file],
  ["magnet link", onlyV2Hash],
] as const)("a %s that only uses BitTorrent v2 is refused with its reason", async (_, input) => {
  await using source = await versionedPeer("v2", folder);
  await using app = await application();
  const server = await app.start();
  const refused = await add(server, input(source));
  expect(refused.status).toBe(422);
  expect(refused.error?.value).toMatchObject({
    detail:
      "Tofu does not support torrents that only use BitTorrent v2 yet. Choose a v1 or hybrid version of this torrent.",
  });
  expect(success(await server.client.state.get()).torrents).toEqual([]);
});
