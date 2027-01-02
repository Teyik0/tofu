import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { infoOf, layersOf, versionedPeer } from "../helpers/hybrid-peer";
import { requestPiece } from "../helpers/piece-request";
import { waitFor } from "../helpers/poll";
import {
  failHybrid,
  forgetPeers,
  ownedFiles,
  storedMetadata,
  storeMetadata,
  verifiedRecords,
} from "../helpers/storage";

type Server = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>;
type Source = Awaited<ReturnType<typeof versionedPeer>>;

const folder = {
  "a.bin": 40_000,
  "b/c.bin": 70_000,
  "d.bin": 16_384,
  "e.txt": 5,
  "z.bin": 100_000,
};
const pieceLength = 16_384;
const missingLayers =
  "The BitTorrent v2 piece layers of this hybrid torrent are missing. Tofu is asking peers for them. Its files and progress stay as they are until then.";
const v2Hash = /&xt=urn:btmh:[0-9a-f]+/u;
const peerAddress = /&x\.pe=[^&]+/u;
const v1Hash = /xt=urn:btih:[0-9a-f]+&/u;
const onlyV1Hash = ({ magnet }: Source) => magnet.replace(v2Hash, "");
const withoutPeers = ({ magnet }: Source) => magnet.replace(peerAddress, "");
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
  ["a magnet link whose only peer is added by hand", folder, {}, withoutPeers],
  [
    "a .torrent file with a single file",
    { "Film.mkv": 100_000 },
    { single: true },
    ({ file }: Source) => file,
  ],
  [
    "a .torrent file with a byte order mark in a name after the padding",
    { "a.bin": 40_000, "\uFEFFb.bin": 70_000 },
    {},
    ({ file }: Source) => file,
  ],
  [
    "a .torrent file with a single file whose name starts with a byte order mark",
    { "\uFEFFFilm.mkv": 100_000 },
    { single: true },
    ({ file }: Source) => file,
  ],
] as const)(
  "a hybrid torrent added from %s downloads, seeds, restarts, verifies, moves and is removed",
  async (_, sizes, options, input) => {
    await using source = await versionedPeer("hybrid", sizes, options);
    const { address, id, torrentFile } = source;
    const files = source.files.map((file) => ({ ...file, path: file.path.replace("\uFEFF", "") }));
    await using app = await application();
    let server = await app.start();
    expect(success(await add(server, input(source)))).toEqual({ id });
    success(await server.client.torrents({ id }).peers.post({ peer: address }));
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

test("files after a padding file keep their number when one is renamed and another skipped", async () => {
  await using source = await versionedPeer("hybrid", folder);
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.file.post({ file: source.file, paused: "true" }));
  const torrent = client.torrents({ id: source.id });
  success(await torrent.rename.post({ name: "renamed.bin", path: "Shared/d.bin" }));
  success(await torrent.files({ index: "3" }).put({ priority: "skip" }));
  success(await torrent.resume.post());
  success(await torrent.peers.post({ peer: source.address }));
  const progress = await waitFor(
    async () => success(await torrent.get()).files.map((file) => file.progress),
    (files) => files.filter((value) => value === 1).length >= 4,
  );
  expect(progress).toEqual([1, 1, 1, 0, 1]);
  await waitFor(
    async () => success(await torrent.get()),
    ({ status }) => status === "seeding",
  );

  const wanted = source.files
    .map((file) => (file.path === "Shared/d.bin" ? { ...file, path: "Shared/renamed.bin" } : file))
    .filter(({ path }) => path !== "Shared/e.txt");
  await expectFiles(app.downloadPath, wanted);
  const onDisk = await Array.fromAsync(
    new Bun.Glob("**/*").scan({ cwd: app.downloadPath, dot: true }),
  );
  expect(onDisk.map((path) => path.replaceAll("\\", "/")).sort()).toEqual(
    wanted.map(({ path }) => path).sort(),
  );

  const { port } = success(await client.host.get()).session;
  const starts = source.files.map((_, index) =>
    source.files
      .slice(0, index)
      .reduce((total, { bytes }) => total + Math.ceil(bytes.length / pieceLength), 0),
  );
  for (const index of [0, 1, 2, 4]) {
    const { bytes } = source.files[index] ?? { bytes: new Uint8Array() };
    const last = Math.ceil(bytes.length / pieceLength) - 1;
    const tail = bytes.subarray(last * pieceLength);
    const padded = new Uint8Array(index === 4 ? tail.length : pieceLength);
    padded.set(tail);
    const piece = (starts[index] ?? 0) + last;
    // biome-ignore lint/performance/noAwaitInLoops: Each request opens one connection.
    expect(await requestPiece(port, source.id, { index: piece, length: padded.length })).toEqual(
      padded,
    );
    expect(
      await requestPiece(port, source.idV2.slice(0, 40), { index: piece, length: tail.length }),
    ).toEqual(new Uint8Array(tail));
  }
});

test("the padding of a hybrid torrent is neither owned, reserved nor deleted", async () => {
  await using source = await versionedPeer("hybrid", folder);
  await using rival = await versionedPeer("v1", { ".pad/9152": 9152 });
  expect(source.torrentFile.includes("4:.pad4:9152")).toBe(true);
  await using app = await application();
  let server = await app.start();
  for (const { address, file, id } of [source, rival]) {
    // biome-ignore lint/performance/noAwaitInLoops: The second torrent arrives while the first owns its files.
    success(await add(server, file));
    success(await server.client.torrents({ id }).peers.post({ peer: address }));
    await seeds(server, id);
  }
  await server.stop();
  const owned: { path: string }[] = JSON.parse(ownedFiles(app.directory, source.id)?.files ?? "[]");
  expect(owned.map(({ path }) => path)).toEqual(source.files.map(({ path }) => path));
  expect(verifiedRecords(app.directory, source.id)).toEqual(source.files.map(() => true));

  server = await app.start();
  await seeds(server, source.id);
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: true }));
  expect(source.files.filter(({ path }) => existsSync(join(app.downloadPath, path)))).toEqual([]);
  await seeds(server, rival.id);
  await expectFiles(app.downloadPath, rival.files);
}, 60_000);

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

test("a hybrid torrent stored without its piece layers says so, keeps its files, and gets them from a peer", async () => {
  await using source = await versionedPeer("hybrid", folder);
  await using app = await application();
  let server = await app.start();
  success(await add(server, source.file));
  success(await server.client.torrents({ id: source.id }).peers.post({ peer: source.address }));
  const seeded = await seeds(server, source.id);
  await waitFor(
    () => verifiedRecords(app.directory, source.id),
    (records) => records.length === source.files.length,
  );
  await server.stop();
  const layers = layersOf(source.torrentFile).subarray(0, -1);
  const complete = storedMetadata(app.directory, source.id);
  const start = complete.indexOf(layers);
  storeMetadata(
    app.directory,
    source.id,
    Buffer.concat([complete.subarray(0, start), complete.subarray(start + layers.length)]),
  );
  forgetPeers(app.directory, source.id);
  const owned = ownedFiles(app.directory, source.id);

  server = await app.start();
  const torrent = server.client.torrents({ id: source.id });
  const waiting = await waitFor(
    async () => success(await torrent.get()),
    ({ error }) => error !== null,
  );
  expect(waiting).toMatchObject({
    completedAt: seeded.completedAt,
    downloaded: seeded.length,
    error: missingLayers,
    files: seeded.files,
    length: seeded.length,
    progress: 1,
    status: "metadata",
    storageIssue: null,
  });
  const verified = await torrent.verify.post();
  expect(verified.status).toBe(409);
  expect(verified.error?.value).toMatchObject({ detail: missingLayers });
  await using rival = await versionedPeer("v1", folder);
  expect((await add(server, rival.file)).status).toBe(409);
  await waitFor(
    async () => success(await torrent.get()),
    ({ error }) => error === missingLayers,
  );
  expect(success(await torrent.get())).toMatchObject({ files: seeded.files, progress: 1 });
  await server.stop();
  expect(ownedFiles(app.directory, source.id)).toEqual(owned);
  await expectFiles(app.downloadPath, source.files);

  server = await app.start();
  await waitFor(
    () => server.client.torrents({ id: source.id }).peers.post({ peer: source.address }),
    ({ status }) => status === 200,
  );
  await seeds(server, source.id);
  await server.stop();
  expect(storedMetadata(app.directory, source.id).indexOf(layers)).toBeGreaterThan(0);
  await expectFiles(app.downloadPath, source.files);
}, 60_000);

test("a hybrid torrent whose files all fit in one piece needs no piece layers", async () => {
  await using source = await versionedPeer("hybrid", { "a.txt": 100, "b.bin": pieceLength });
  const start = source.torrentFile.indexOf("12:piece layersde");
  expect(source.torrentFile.subarray(start).toString()).toBe("12:piece layersdee");
  const bare = Buffer.concat([source.torrentFile.subarray(0, start), Buffer.from("e")]);
  await using app = await application();
  let server = await app.start();
  success(await add(server, new File([new Uint8Array(bare)], "bare.torrent")));
  let torrent = server.client.torrents({ id: source.id });
  const waiting = await waitFor(
    async () => success(await torrent.get()),
    ({ error, status }) => error !== null || status === "idle",
  );
  expect(waiting).toMatchObject({ error: null, status: "idle" });
  success(await torrent.peers.post({ peer: source.address }));
  await seeds(server, source.id);
  await server.stop();
  storeMetadata(app.directory, source.id, bare);
  forgetPeers(app.directory, source.id);

  server = await app.start();
  torrent = server.client.torrents({ id: source.id });
  await seeds(server, source.id);
  success(await torrent.verify.post());
  await seeds(server, source.id);
  await expectFiles(app.downloadPath, source.files);
});

test("malformed .torrent files are refused at once and the server keeps answering", async () => {
  await using source = await versionedPeer("hybrid", folder);
  await using app = await application();
  const { client } = await app.start();
  const { torrentFile } = source;
  const nested = Buffer.concat([
    Buffer.from("d1:a"),
    Buffer.from("l".repeat(200_000)),
    Buffer.from("e".repeat(200_000)),
    torrentFile.subarray(1),
  ]);
  const inputs = [
    Buffer.from("d1:ali5"),
    Buffer.from("d1:al-3:e"),
    Buffer.from("d1:a1e3:abce"),
    Buffer.from("d1:a99999999999:abce"),
    Buffer.from("d1:a"),
    Buffer.from("l4:infoe"),
    Buffer.from("d4:infoi5ee"),
    Buffer.from("1".repeat(1_000_000)),
    torrentFile.subarray(0, -1),
    torrentFile.subarray(0, torrentFile.length / 2),
    nested,
  ];
  for (const input of inputs) {
    const file = new File([new Uint8Array(input)], "malformed.torrent");
    const started = performance.now();
    // biome-ignore lint/performance/noAwaitInLoops: Each answer proves that the server is not blocked.
    const refused = await client.torrents.file.post({ file, paused: "true" });
    expect(refused.status).toBe(400);
    expect(refused.error?.value).toMatchObject({
      detail: "Invalid magnet link or .torrent file (BitTorrent v1 required)",
    });
    expect(performance.now() - started).toBeLessThan(2000);
  }
  expect(success(await client.state.get()).torrents).toEqual([]);
  success(await client.torrents.file.post({ file: source.file, paused: "true" }));
});

test("a malformed .torrent in a watched folder neither blocks the start nor the files beside it", async () => {
  await using first = await versionedPeer("hybrid", folder);
  await using second = await versionedPeer("v1", { "Film.mkv": 100_000 });
  await using app = await application();
  const configured = await app.start();
  success(
    await configured.client.destinations({ id: "default" }).put({
      autoAddTorrentFiles: true,
      downloadPath: app.downloadPath,
      name: "Downloads",
    }),
  );
  await configured.stop();

  const malformed = join(app.downloadPath, "a-malformed.torrent");
  await Bun.write(malformed, "d1:al-3:e");
  for (const { id, torrentFile } of [first, second]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each start finds the malformed file and one new file.
    await Bun.write(join(app.downloadPath, `${id}.torrent`), torrentFile);
    const { client, stop } = await app.start();
    const { torrents } = await waitFor(
      async () => success(await client.state.get()),
      (state) => state.torrents.some((torrent) => torrent.id === id),
    );
    expect(torrents).toHaveLength(id === first.id ? 1 : 2);
    expect(await Bun.file(malformed).text()).toBe("d1:al-3:e");
    await stop();
  }
}, 60_000);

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
