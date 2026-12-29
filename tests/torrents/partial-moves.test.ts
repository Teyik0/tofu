import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, symlink, truncate } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { advanceClock, controlMoves, moveServer } from "../helpers/interrupted-move";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;

const pieceSize = 16_384;
const episodeSize = 70_000;
const sharedPiece = Math.floor(episodeSize / pieceSize) * pieceSize;
const episodes = ["Episode 1.mkv", "Episode 2.mkv"].map((name, index) => ({
  bytes: Buffer.alloc(episodeSize, index + 1),
  name,
}));

const contents = Object.fromEntries(episodes.map(({ bytes, name }) => [name, bytes]));

async function expectContent(path: string, bytes: Uint8Array) {
  expect(Buffer.compare(await Bun.file(path).bytes(), bytes)).toBe(0);
}

const hostOf = async ({ client }: Server, id: string) =>
  success(await client.torrents({ id }).host.get());

const detailOf = async ({ client }: Server, id: string) =>
  success(await client.torrents({ id }).get());

const postponed = (server: Server, id: string) =>
  waitFor(
    async () => await hostOf(server, id),
    ({ moveError }) => moveError?.includes("already in the final folder") === true,
  );

const moved = (server: Server, id: string) =>
  waitFor(
    async () => await hostOf(server, id),
    ({ finalPath }) => finalPath === null,
  );

const settled = (server: Server, id: string) =>
  waitFor(
    async () => await detailOf(server, id),
    ({ status }) => status === "seeding" || status === "error",
  );

const prioritize = async ({ client }: Server, id: string, priority: "normal" | "skip") =>
  success(await client.torrents({ id }).files({ index: "1" }).put({ priority }));

test.each([
  { damage: async () => undefined, state: "whose first bytes arrived afterward", valid: 58_080 },
  {
    damage: async (path: string) => await truncate(path, 0),
    state: "that is shorter on disk",
    valid: 0,
  },
])(
  "a file unticked during the download $state keeps its bytes through the move",
  async ({ damage, valid }) => {
    await using seed = await application();
    const source = await seededSeason(seed, contents);
    await using app = await application();
    let server = await app.start();
    const incomplete = join(app.directory, "incomplete");
    success(await server.client.settings.patch({ incompletePath: incomplete }));
    const season = join(app.downloadPath, "Season");
    const occupied = join(season, episodes[0]?.name ?? "");
    success(await server.client.torrents.file.post({ file: source.file, paused: "false" }));
    await Bun.write(occupied, "Another file of the user");
    await source.connect(server.client);
    await postponed(server, source.id);
    expect((await settled(server, source.id)).status).toBe("seeding");
    await source.disconnect();
    await server.stop();

    const folder = join(incomplete, source.id, "Season");
    const [first, second] = episodes.map(({ name }) => join(folder, name)) as [string, string];
    const [firstBytes, secondBytes] = episodes.map(({ bytes }) => Buffer.from(bytes)) as [
      Buffer,
      Buffer,
    ];
    await Bun.write(first, firstBytes.fill(9, sharedPiece));
    await Bun.write(second, secondBytes.fill(9, 0, sharedPiece + pieceSize - episodeSize));
    await damage(second);
    await rm(occupied);
    server = await app.start();
    success(
      await waitFor(
        async () => await server.client.torrents({ id: source.id }).repair.post(),
        ({ status }) => status !== 409,
      ),
    );
    await waitFor(
      async () => await detailOf(server, source.id),
      ({ files, storageIssue }) =>
        storageIssue === null &&
        files[0]?.downloaded === sharedPiece &&
        files[1]?.downloaded === valid,
    );
    await prioritize(server, source.id, "skip");
    await waitFor(
      () => existsSync(join(folder, ".zigtorrent.parts")),
      (exists) => exists,
    );
    await source.connect(server.client);
    await moved(server, source.id);
    expect(await settled(server, source.id)).toMatchObject({ error: null, status: "seeding" });
    await source.disconnect();
    const parts = join(season, ".zigtorrent.parts");
    expect(existsSync(parts)).toBe(true);
    await expectContent(occupied, episodes[0]?.bytes ?? Buffer.alloc(0));
    if (valid > 0) {
      await prioritize(server, source.id, "normal");
      await waitFor(
        () => existsSync(parts),
        (exists) => !exists,
      );
      await expectContent(join(season, "Episode 2.mkv"), episodes[1]?.bytes ?? Buffer.alloc(0));
    }
  },
  90_000,
);

test("a file ticked while the move starts keeps the download in the incomplete folder", async () => {
  await using seed = await application();
  const source = await seededSeason(seed, contents);
  await using app = await application({ entry: moveServer });
  const real = join(app.directory, "real");
  const link = join(app.directory, "link");
  const occupied = join(real, "Season", "Episode 1.mkv");
  await mkdir(real);
  await symlink(real, link, "junction");
  const server = await app.start();
  const incomplete = join(app.directory, "incomplete");
  const destination = success(
    await server.client.destinations.post({
      downloadPath: link,
      incompletePath: incomplete,
      name: "Series",
    }),
  );
  success(
    await server.client.torrents.file.post({
      destinationId: destination.id,
      file: source.file,
      paused: "true",
    }),
  );
  await Bun.write(occupied, "Another file of the user");
  await prioritize(server, source.id, "skip");
  success(await server.client.torrents({ id: source.id }).resume.post());
  await source.connect(server.client);
  await postponed(server, source.id);
  await settled(server, source.id);
  await source.disconnect();
  await rm(join(real, "Season"), { recursive: true });

  await controlMoves(app, ["inspect"]);
  await advanceClock(app, 2);
  await Bun.sleep(1500);
  const ticked = prioritize(server, source.id, "normal");
  await Promise.race([ticked, Bun.sleep(2000)]);
  await controlMoves(app, []);
  await ticked;
  await Bun.sleep(3000);
  expect(await hostOf(server, source.id)).toMatchObject({
    finalPath: link,
    moveError: expect.not.stringContaining("unavailable"),
    savePath: join(incomplete, source.id),
  });
  expect((await detailOf(server, source.id)).error).toBeNull();
  expect(await readdir(real)).toEqual([]);

  await source.connect(server.client);
  await moved(server, source.id);
  for (const { bytes, name } of episodes) {
    // biome-ignore lint/performance/noAwaitInLoops: Each file is compared on its own.
    await expectContent(join(real, "Season", name), bytes);
  }
}, 90_000);

test("a move waits while another torrent has its parts file in the final folder", async () => {
  await using firstSeed = await application();
  await using secondSeed = await application();
  const [earlier, later] = await Promise.all([
    seededSeason(firstSeed, contents),
    seededSeason(secondSeed, {
      "Episode 3.mkv": Buffer.alloc(4 * pieceSize, 3),
      "Episode 4.mkv": Buffer.alloc(4 * pieceSize, 4),
    }),
  ]);
  await using app = await application({ entry: moveServer });
  let server = await app.start();
  const season = join(app.downloadPath, "Season");
  const downloadFirstFile = async ({ connect, file, id }: typeof earlier) => {
    success(await server.client.torrents.file.post({ file, paused: "true" }));
    await prioritize(server, id, "skip");
    success(await server.client.torrents({ id }).resume.post());
    await connect(server.client);
    expect(await settled(server, id)).toMatchObject({ error: null, status: "seeding" });
  };
  const stored = async () =>
    await Promise.all(
      (await readdir(season))
        .sort()
        .map(async (name) => [name, Bun.hash(await Bun.file(join(season, name)).bytes())]),
    );
  await downloadFirstFile(earlier);
  const before = await stored();
  expect(before.map(([name]) => name)).toContain(".zigtorrent.parts");

  const incomplete = join(app.directory, "incomplete");
  success(await server.client.settings.patch({ incompletePath: incomplete }));
  await downloadFirstFile(later);
  await postponed(server, later.id);
  await server.stop();
  server = await app.start();
  await postponed(server, later.id);
  for (const { id } of [earlier, later]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is checked on its own.
    expect(await settled(server, id)).toMatchObject({ error: null, status: "seeding" });
  }
  expect(await stored()).toEqual(before);

  await prioritize(server, earlier.id, "normal");
  await earlier.connect(server.client);
  await waitFor(
    () => existsSync(join(season, ".zigtorrent.parts")),
    (exists) => !exists,
  );
  await advanceClock(app, 5);
  await moved(server, later.id);
  await waitFor(
    async () =>
      await server.client
        .torrents({ id: later.id })
        .files({ index: "1" })
        .put({ priority: "normal" }),
    ({ status }) => status !== 409,
  );
  await later.connect(server.client);
  await waitFor(
    async () => await detailOf(server, later.id),
    ({ files }) => files[1]?.progress === 1,
  );
  await expectContent(join(season, "Episode 4.mkv"), Buffer.alloc(4 * pieceSize, 4));
  await expectContent(join(season, "Episode 2.mkv"), episodes[1]?.bytes ?? Buffer.alloc(0));
}, 120_000);
