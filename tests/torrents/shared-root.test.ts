import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, readdir, rename } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { openDatabase } from "../helpers/database";
import { versionedPeer } from "../helpers/hybrid-peer";
import { controlMoves, interruptedDefaultMove, moveServer } from "../helpers/interrupted-move";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];
type Season = Pick<Awaited<ReturnType<typeof seededSeason>>, "connect" | "file" | "id">;

const size = 70_000;
const oldName = ".zigtorrent.parts";
const ownName = ({ id }: Season) => `.zigtorrent-${id}.parts`;

const episodes = (first: number, fill: number) => ({
  [`Episode ${first}.mkv`]: Buffer.alloc(size, fill),
  [`Episode ${first + 1}.mkv`]: Buffer.alloc(size, fill + 1),
});

const detailOf = async (client: Client, { id }: Season) =>
  success(await client.torrents({ id }).get());

const prioritize = async (client: Client, { id }: Season, priority: "normal" | "skip") =>
  success(
    await waitFor(
      async () => await client.torrents({ id }).files({ index: "1" }).put({ priority }),
      ({ status }) => status !== 409,
    ),
  );

const settled = async (client: Client, torrent: Season) =>
  await waitFor(
    async () => await detailOf(client, torrent),
    ({ error, status }) => error !== null || status === "seeding",
  );

const seeding = { error: null, status: "seeding", storageIssue: null };

async function download(client: Client, torrent: Season, unticked: boolean) {
  success(await client.torrents.file.post({ file: torrent.file, paused: "true" }));
  if (unticked) {
    await prioritize(client, torrent, "skip");
  }
  success(await client.torrents({ id: torrent.id }).resume.post());
  await torrent.connect(client);
  expect(await settled(client, torrent)).toMatchObject(seeding);
}

const contentOf = async (path: string) => Buffer.from(await Bun.file(path).bytes());

async function withOldPartsFile(app: Application, torrent: Season, paused = false) {
  const server = await app.start();
  await download(server.client, torrent, true);
  if (paused) {
    success(await server.client.torrents({ id: torrent.id }).pause.post());
  }
  const { received } = await detailOf(server.client, torrent);
  await server.stop();
  const season = join(app.downloadPath, "Season");
  await rename(join(season, ownName(torrent)), join(season, oldName));
  return { received, season };
}

async function expectKeptPieces(client: Client, torrent: Season, received: number) {
  await prioritize(client, torrent, "normal");
  await torrent.connect(client);
  const ticked = await waitFor(
    async () => await detailOf(client, torrent),
    ({ error, files, received: total }) =>
      error !== null || (files[1]?.progress === 1 && total >= 2 * size),
  );
  expect(ticked.error).toBeNull();
  expect(received).toBeGreaterThan(size);
  expect(ticked.received).toBe(2 * size);
}

test.each([
  { fill: 31, first: true, second: true, unticked: "in both" },
  { fill: 41, first: true, second: false, unticked: "in the first" },
  { fill: 51, first: false, second: true, unticked: "in the second" },
  { fill: 61, first: false, second: false, unticked: "in none" },
])(
  "two torrents with the same root folder and a file unticked $unticked work side by side",
  async ({ fill, first, second }) => {
    await using firstSeed = await application();
    await using secondSeed = await application();
    const contents = { ...episodes(1, fill), ...episodes(3, fill + 2) };
    const [one, two] = await Promise.all([
      seededSeason(firstSeed, episodes(1, fill)),
      seededSeason(secondSeed, episodes(3, fill + 2)),
    ]);
    await using app = await application();
    let server = await app.start();
    await download(server.client, one, first);
    await download(server.client, two, second);
    await server.stop();
    server = await app.start();
    for (const torrent of [one, two]) {
      // biome-ignore-start lint/performance/noAwaitInLoops: Each torrent is checked on its own.
      expect(await settled(server.client, torrent)).toMatchObject(seeding);
      success(await server.client.torrents({ id: torrent.id }).verify.post());
      expect(await settled(server.client, torrent)).toMatchObject(seeding);
      // biome-ignore-end lint/performance/noAwaitInLoops: Each torrent is checked on its own.
    }
    await prioritize(server.client, one, "normal");
    await prioritize(server.client, two, "normal");
    await Promise.all([one.connect(server.client), two.connect(server.client)]);
    await waitFor(
      async () => await Promise.all([detailOf(server.client, one), detailOf(server.client, two)]),
      (details) => details.every(({ files }) => files.every(({ progress }) => progress === 1)),
    );
    const season = join(app.downloadPath, "Season");
    await waitFor(
      async () => (await readdir(season)).sort(),
      (names) => names.length === 4,
    );
    for (const [name, bytes] of Object.entries(contents)) {
      // biome-ignore lint/performance/noAwaitInLoops: Each file is compared on its own.
      expect(await contentOf(join(season, name))).toEqual(bytes);
    }
  },
  90_000,
);

test("an old parts file takes the name of its torrent and keeps its pieces", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(1, 71));
  await using app = await application();
  const { received, season } = await withOldPartsFile(app, torrent);
  const pieces = await contentOf(join(season, oldName));
  let server = await app.start();
  expect(await settled(server.client, torrent)).toMatchObject(seeding);
  expect(existsSync(join(season, oldName))).toBe(false);
  await server.stop();
  expect(await contentOf(join(season, ownName(torrent)))).toEqual(pieces);
  server = await app.start();
  expect(await settled(server.client, torrent)).toMatchObject(seeding);
  await expectKeptPieces(server.client, torrent, received);
  expect(await contentOf(join(season, "Episode 2.mkv"))).toEqual(Buffer.alloc(size, 72));
}, 60_000);

test.each([
  {
    bytes: Buffer.concat([Buffer.from("ZTP1"), Buffer.alloc(20, 7), Buffer.alloc(64, 1)]),
    fill: 81,
    kind: "of another torrent",
  },
  { bytes: Buffer.from("A file of the user"), fill: 91, kind: "that Tofu did not create" },
])(
  "a file $kind under the old parts name is left alone",
  async ({ bytes, fill }) => {
    await using seed = await application();
    const torrent = await seededSeason(seed, episodes(1, fill));
    await using app = await application();
    const old = join(app.downloadPath, "Season", oldName);
    await Bun.write(old, bytes);
    let server = await app.start();
    await download(server.client, torrent, true);
    await server.stop();
    server = await app.start();
    expect(await settled(server.client, torrent)).toMatchObject(seeding);
    success(await server.client.torrents({ id: torrent.id }).delete({ deleteFiles: true }));
    expect(await contentOf(old)).toEqual(bytes);
    expect(await readdir(join(app.downloadPath, "Season"))).toEqual([oldName]);
  },
  60_000,
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an old parts file that cannot be renamed is still used, and renamed at a later start",
  async () => {
    await using seed = await application();
    const torrent = await seededSeason(seed, episodes(1, 101));
    await using app = await application();
    const { received, season } = await withOldPartsFile(app, torrent);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => await chmod(season, 0o755));
    await chmod(season, 0o555);
    let server = await app.start();
    expect(await settled(server.client, torrent)).toMatchObject(seeding);
    expect((await readdir(season)).sort()).toEqual([oldName, "Episode 1.mkv"]);
    await server.stop();
    await chmod(season, 0o755);
    server = await app.start();
    expect(await settled(server.client, torrent)).toMatchObject(seeding);
    expect(existsSync(join(season, oldName))).toBe(false);
    await expectKeptPieces(server.client, torrent, received);
  },
  60_000,
);

test("an old parts file follows a paused torrent that moves, and is removed with it", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(1, 111));
  await using app = await application();
  const { received, season } = await withOldPartsFile(app, torrent, true);
  const { client } = await app.start();
  const elsewhere = join(app.directory, "elsewhere");
  success(
    await client
      .destinations({ id: "default" })
      .put({ downloadPath: elsewhere, moveFiles: true, name: "Downloads" }),
  );
  expect(await readdir(season)).toEqual([]);
  expect((await readdir(join(elsewhere, "Season"))).sort()).toEqual([
    ownName(torrent),
    "Episode 1.mkv",
  ]);
  success(await client.torrents({ id: torrent.id }).resume.post());
  await expectKeptPieces(client, torrent, received);
  success(await client.torrents({ id: torrent.id }).delete({ deleteFiles: true }));
  expect(existsSync(join(elsewhere, "Season"))).toBe(false);
}, 60_000);

test("an old parts file keeps its name while an interrupted move waits for its drive", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(1, 121));
  await using app = await application({ entry: moveServer });
  const { received, season } = await withOldPartsFile(app, torrent, true);
  const drive = join(app.directory, "drive");
  await interruptedDefaultMove(app, await app.start(), join(drive, "library"), [
    "copy",
    "before-commit",
  ]);
  await rename(drive, `${drive}-away`);
  await Bun.write(drive, "Not a folder while the drive is away");
  const { client } = await app.start();
  success(
    await waitFor(
      async () => await client.torrents({ id: torrent.id }).resume.post(),
      ({ status }) => status !== 409,
    ),
  );
  expect(await settled(client, torrent)).toMatchObject(seeding);
  expect((await readdir(season)).sort()).toEqual([oldName, "Episode 1.mkv"]);
  await expectKeptPieces(client, torrent, received);
  expect(await contentOf(join(season, "Episode 2.mkv"))).toEqual(Buffer.alloc(size, 122));
}, 60_000);

test.each([
  { crash: false, name: "alone in its folder", neighbor: false },
  { crash: false, name: "beside another paused torrent", neighbor: true },
  { crash: true, name: "when Tofu ends during the rename", neighbor: false },
])(
  "a paused torrent renamed with its old parts file seeds again, $name",
  async ({ crash, neighbor }) => {
    await using seed = await application();
    const torrent = await seededSeason(seed, episodes(1, 131));
    await using otherSeed = await application();
    await using app = await application({ entry: moveServer });
    const { received, season } = await withOldPartsFile(app, torrent, true);
    let server = await app.start();
    if (neighbor) {
      const other = await seededSeason(otherSeed, episodes(3, 141));
      success(await server.client.torrents.file.post({ file: other.file, paused: "true" }));
    }
    const renameEpisode = async () =>
      await server.client
        .torrents({ id: torrent.id })
        .rename.post({ name: "First.mkv", path: "Season/Episode 1.mkv" });
    if (crash) {
      await controlMoves(app, ["after-commit"]);
      await Promise.allSettled([renameEpisode(), server.child.exited]);
      await server.stop();
      await controlMoves(app, []);
      server = await app.start();
    } else {
      success(await renameEpisode());
    }
    success(
      await waitFor(
        async () => await server.client.torrents({ id: torrent.id }).resume.post(),
        ({ status }) => status !== 409,
      ),
    );
    expect(await settled(server.client, torrent)).toMatchObject(seeding);
    expect((await readdir(season)).sort()).toEqual([ownName(torrent), "First.mkv"]);
    await expectKeptPieces(server.client, torrent, received);
    expect(await contentOf(join(season, "Episode 2.mkv"))).toEqual(Buffer.alloc(size, 132));
    success(await server.client.torrents({ id: torrent.id }).delete({ deleteFiles: true }));
    expect(existsSync(season)).toBe(false);
  },
  90_000,
);

test("renaming a paused torrent leaves the old parts file of another torrent in its folder", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(1, 151));
  await using otherSeed = await application();
  const other = await seededSeason(otherSeed, episodes(3, 161));
  await using app = await application();
  const { season } = await withOldPartsFile(app, torrent, true);
  await rename(join(season, oldName), join(season, ownName(torrent)));
  const { received } = await withOldPartsFile(app, other, true);
  const kept = await contentOf(join(season, oldName));
  const { client } = await app.start();
  success(
    await client
      .torrents({ id: torrent.id })
      .rename.post({ name: "First.mkv", path: "Season/Episode 1.mkv" }),
  );
  expect(await contentOf(join(season, oldName))).toEqual(kept);
  success(await client.torrents({ id: other.id }).resume.post());
  await expectKeptPieces(client, other, received);
}, 90_000);

test("a torrent that an earlier version stopped with WouldBlock starts again after the update", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(1, 161));
  await using app = await application();
  let server = await app.start();
  success(await server.client.torrents.file.post({ file: torrent.file, paused: "false" }));
  await server.stop();
  {
    using database = openDatabase(app.directory);
    database.run(
      "UPDATE torrents SET value = json_set(value, '$.detail.error', 'Error: WouldBlock', '$.detail.status', 'error')",
    );
  }
  server = await app.start();
  await torrent.connect(server.client);
  expect(await settled(server.client, torrent)).toMatchObject(seeding);
}, 60_000);

test("a torrent with long and unusual names starts, verifies and restarts", async () => {
  await using seed = await application();
  const names = ["\u{1F3AC} Cafe\u0301 [1080p] 'été' #1.mkv", `${"n".repeat(251)}.mkv`];
  const torrent = await seededSeason(
    seed,
    Object.fromEntries(names.map((name, index) => [name, Buffer.alloc(size, 131 + index)])),
  );
  await using app = await application();
  let server = await app.start();
  await download(server.client, torrent, false);
  success(await server.client.torrents({ id: torrent.id }).verify.post());
  expect(await settled(server.client, torrent)).toMatchObject(seeding);
  await server.stop();
  server = await app.start();
  expect(await settled(server.client, torrent)).toMatchObject(seeding);
  expect((await readdir(join(app.downloadPath, "Season"))).length).toBe(2);
}, 60_000);

test.each([
  { fill: 141, names: ["\uFEFFEpisode 1.mkv", "\uFF25pisode 2.mkv"], which: "the first file" },
  { fill: 151, names: ["\uFEFFEpisode 1.mkv", "\uFEFFEpisode 2.mkv"], which: "every file" },
])(
  "a byte order mark in the name of $which keeps the shared pieces after a restart",
  async ({ fill, names }) => {
    const contents = names.map((_, index) => Buffer.alloc(size, fill + index));
    await using source = await peer(undefined, "Season", {
      files: Object.fromEntries(names.map((name, index) => [name, contents[index] as Buffer])),
    });
    const { address, id } = source;
    const torrent: Season = {
      connect: async (client) =>
        void success(await client.torrents({ id }).peers.post({ peer: address })),
      file: new File([new Uint8Array(source.torrentFile)], "Season.torrent"),
      id,
    };
    await using app = await application();
    const season = join(app.downloadPath, "Season");
    let server = await app.start();
    await download(server.client, torrent, true);
    const { received } = await detailOf(server.client, torrent);
    const stored = (await readdir(season)).sort();
    expect(stored).toEqual([ownName(torrent), "Episode 1.mkv"]);
    await server.stop();
    server = await app.start();
    expect(await settled(server.client, torrent)).toMatchObject(seeding);
    expect((await readdir(season)).sort()).toEqual(stored);
    await expectKeptPieces(server.client, torrent, received);
    expect(
      await Promise.all(names.map((name) => contentOf(join(season, name.replace("\uFEFF", ""))))),
    ).toEqual(contents);
  },
  60_000,
);

test("files that another program uses are refused with what to do", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(1, 161));
  await using holder = await application();
  const { client, stop } = await holder.start();
  await download(client, torrent, true);
  await using app = await application();
  const { client: other } = await app.start();
  success(await other.torrents.file.post({ file: torrent.file, paused: "true" }));
  await prioritize(other, torrent, "skip");
  const locate = async () =>
    await other.torrents({ id: torrent.id }).locate.post({ downloadPath: holder.downloadPath });
  expect(await locate()).toMatchObject({
    error: {
      status: 409,
      value: { detail: expect.stringContaining("Close that program or pause that torrent") },
    },
  });
  await stop();
  success(await locate());
  success(await other.torrents({ id: torrent.id }).resume.post());
  expect(await settled(other, torrent)).toMatchObject(seeding);
}, 60_000);

test("a paused torrent is removed with its old parts file", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(1, 121));
  await using app = await application();
  const { season } = await withOldPartsFile(app, torrent, true);
  const { client } = await app.start();
  success(await client.torrents({ id: torrent.id }).delete({ deleteFiles: true }));
  expect(existsSync(season)).toBe(false);
}, 60_000);

test("a hybrid torrent with an unselected file starts, restarts and completes", async () => {
  await using source = await versionedPeer("hybrid", { "a.bin": size, "b.bin": size });
  const { address, id } = source;
  const torrent: Season = {
    connect: async (client) =>
      void success(await client.torrents({ id }).peers.post({ peer: address })),
    file: source.file,
    id,
  };
  await using app = await application();
  const shared = join(app.downloadPath, "Shared");
  let server = await app.start();
  await download(server.client, torrent, true);
  await server.stop();
  server = await app.start();
  expect(await settled(server.client, torrent)).toMatchObject(seeding);
  expect(await readdir(shared)).toEqual(["a.bin"]);
  await prioritize(server.client, torrent, "normal");
  await torrent.connect(server.client);
  await waitFor(
    async () => await detailOf(server.client, torrent),
    ({ files }) => files.every(({ progress }) => progress === 1),
  );
  for (const { bytes, path } of source.files) {
    // biome-ignore lint/performance/noAwaitInLoops: Each file is compared on its own.
    expect(Buffer.compare(await contentOf(join(app.downloadPath, path)), bytes)).toBe(0);
  }
}, 60_000);
