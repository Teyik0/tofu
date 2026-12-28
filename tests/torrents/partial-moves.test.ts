import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, symlink, truncate } from "node:fs/promises";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { advanceClock, controlMoves, moveServer } from "../helpers/interrupted-move";
import { waitFor } from "../helpers/poll";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;

const pieceSize = 16_384;
const episodeSize = 70_000;
const sharedPiece = Math.floor(episodeSize / pieceSize) * pieceSize;
const episodes = ["Episode 1.mkv", "Episode 2.mkv"].map((name, index) => ({
  bytes: Buffer.alloc(episodeSize, index + 1),
  name,
}));

async function expectContent(path: string, bytes: Uint8Array) {
  expect(Buffer.compare(await Bun.file(path).bytes(), bytes)).toBe(0);
}

async function seededSeason(seed: Application) {
  const { client } = await seed.start();
  const folder = join(seed.downloadPath, "Season");
  await Promise.all(episodes.map(({ bytes, name }) => Bun.write(join(folder, name), bytes)));
  const { torrent } = success(
    await client["torrent-creation"].post({
      comment: "",
      path: folder,
      pieceSize: "16384",
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const { infoHash: id } = await parseTorrent(new Uint8Array(await torrent.arrayBuffer()));
  const { port } = success(await client.host.get()).session;
  return {
    id,
    async connect(server: Server) {
      success(await client.torrents({ id }).resume.post());
      success(await server.client.torrents({ id }).peers.post({ peer: `127.0.0.1:${port}` }));
    },
    disconnect: async () => success(await client.torrents({ id }).pause.post()),
    file: torrent,
  };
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
    const source = await seededSeason(seed);
    await using app = await application();
    let server = await app.start();
    const incomplete = join(app.directory, "incomplete");
    success(await server.client.settings.patch({ incompletePath: incomplete }));
    const season = join(app.downloadPath, "Season");
    const occupied = join(season, episodes[0]?.name ?? "");
    success(await server.client.torrents.file.post({ file: source.file, paused: "false" }));
    await Bun.write(occupied, "Another file of the user");
    await source.connect(server);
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
    await source.connect(server);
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
  const source = await seededSeason(seed);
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
  await source.connect(server);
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

  await source.connect(server);
  await moved(server, source.id);
  for (const { bytes, name } of episodes) {
    // biome-ignore lint/performance/noAwaitInLoops: Each file is compared on its own.
    await expectContent(join(real, "Season", name), bytes);
  }
}, 90_000);
