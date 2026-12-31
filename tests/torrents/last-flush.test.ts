import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { reuseTorrent } from "../helpers/reuse-torrent";
import { verifiedRecords } from "../helpers/storage";

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];

const length = 65_536;
const entry = "tests/helpers/servers/share-dates-server.ts";
const never = { action: "pause" as const, inactiveMinutes: -1, minutes: -1, ratio: -1 };

const detailOf = async (client: Client, id: string) => success(await client.torrents({ id }).get());
const hostOf = async (client: Client, id: string) =>
  success(await client.torrents({ id }).host.get());

async function seeds(client: Client, id: string) {
  await waitFor(
    async () => await detailOf(client, id),
    ({ status }) => status === "seeding",
    30_000,
  );
}

async function flushesStart(app: Application, ready: (paths: string[]) => boolean) {
  const started = Bun.file(join(app.directory, "state", "started-flushes"));
  await waitFor(
    async () => ((await started.exists()) ? (await started.text()).trim().split("\n") : []),
    ready,
    30_000,
  );
}

async function answersIn(limit: number, answers: () => Promise<unknown>) {
  const startedAt = Date.now();
  await answers();
  expect(Date.now() - startedAt).toBeLessThan(limit);
}

test.each([
  { downloadLimit: -1, first: "the download ends", ticked: "after" },
  { downloadLimit: 2 * length, first: "another file is ticked", ticked: "before" },
])(
  "no finished file is lost when $first during the flush of the others",
  async ({ downloadLimit, ticked }) => {
    await using source = await peer(undefined, "Season", {
      files: {
        "1.mkv": Buffer.alloc(length, 1),
        "2.mkv": Buffer.alloc(24 * length, 2),
        "3.mkv": Buffer.alloc(length, 3),
      },
    });
    const { id } = source;
    await using app = await application({ entry });
    let server = await app.start();
    const torrent = server.client.torrents({ id });
    const file = new File([new Uint8Array(source.torrentFile)], "season.torrent");
    success(await server.client.settings.patch({ downloadLimit }));
    success(await server.client.torrents.file.post({ file, paused: "true" }));
    success(await torrent.files({ index: "2" }).put({ priority: "skip" }));
    success(await torrent.resume.post());
    success(await torrent.peers.post({ peer: source.address }));
    if (ticked === "after") {
      await seeds(server.client, id);
    }
    await flushesStart(app, (paths) => paths.some((path) => path.endsWith("1.mkv")));
    await answersIn(4000, async () => {
      success(await torrent.files({ index: "2" }).put({ priority: "normal" }));
      success(await server.client.settings.patch({ downloadLimit: -1 }));
    });
    await waitFor(
      () => verifiedRecords(app.directory, id),
      (files) => files.length === 3,
      60_000,
    );
    expect(await detailOf(server.client, id)).toMatchObject({
      progress: 1,
      status: "seeding",
      storageIssue: null,
    });
    await server.stop();
    server = await app.start();
    await seeds(server.client, id);
    expect(await detailOf(server.client, id)).toMatchObject({ error: null, storageIssue: null });
    await waitFor(
      () => verifiedRecords(app.directory, id),
      (files) => files.length === 3 && files.every(Boolean),
      60_000,
    );
  },
  120_000,
);

test("fifty files whose flush never ends do not hold quitting", async () => {
  await using app = await application({ entry });
  const { client, stop } = await app.start();
  const count = 50;
  for (let index = 0; index < count; index += 1) {
    const path = join(app.downloadPath, `Stuck ${index}.mkv`);
    // biome-ignore lint/performance/noAwaitInLoops: One torrent is created at a time.
    await Bun.write(path, Buffer.alloc(length, index));
    success(
      await client["torrent-creation"].post({
        comment: "",
        path,
        pieceSize: "16384",
        private: false,
        startSeeding: true,
        trackers: [],
      }),
    );
  }
  await flushesStart(app, (paths) => new Set(paths).size === count);
  await answersIn(5000, stop);
}, 120_000);

test("a finished download moves after its last flush, and one that never ends holds only its torrent", async () => {
  await using stuck = await peer(length, "Stuck.mkv");
  await using film = await peer(length, "Film.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  success(await client.settings.patch({ incompletePath: join(app.directory, "incomplete") }));
  for (const { id, magnet } of [stuck, film]) {
    // biome-ignore lint/performance/noAwaitInLoops: The stuck torrent comes first in the library.
    success(await client.torrents.post({ paused: false, source: magnet }));
    await seeds(client, id);
  }
  await waitFor(
    async () => await hostOf(client, film.id),
    ({ finalPath }) => finalPath === null,
    30_000,
  );
  await seeds(client, film.id);
  expect(film.bytes.equals(await Bun.file(join(app.downloadPath, film.filename)).bytes())).toBe(
    true,
  );
  expect(await hostOf(client, stuck.id)).toMatchObject({
    finalPath: app.downloadPath,
    moveError: null,
  });
  await waitFor(
    async () => await hostOf(client, stuck.id),
    ({ moveError }) => moveError?.includes("still being written") === true,
    70_000,
  );
  expect(existsSync(join(app.downloadPath, stuck.filename))).toBe(false);
  await seeds(client, stuck.id);
  await Bun.write(join(app.directory, "state", "released-flushes"), "");
  await waitFor(
    async () => await hostOf(client, stuck.id),
    ({ finalPath, moveError }) => finalPath === null && moveError === null,
    30_000,
  );
  await seeds(client, stuck.id);
  expect(stuck.bytes.equals(await Bun.file(join(app.downloadPath, stuck.filename)).bytes())).toBe(
    true,
  );
}, 180_000);

test("a torrent removed by its seeding limit during the last flush finds its files again", async () => {
  await using source = await peer(length, "Stuck.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  const downloadPath = join(app.directory, "NormalDisk");
  success(await client.destinations({ id: "default" }).put({ downloadPath, name: "NormalDisk" }));
  success(
    await client.settings.patch({ seeding: { ...never, action: "remove" as const, minutes: 0 } }),
  );
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.seeding.removals.get()),
    (removals) => removals.length === 1,
  );
  const path = join(downloadPath, source.filename);
  expect(source.bytes.equals(await Bun.file(path).bytes())).toBe(true);
  success(await client.settings.patch({ seeding: never }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await seeds(client, source.id);
  expect(await detailOf(client, source.id)).toMatchObject({ error: null, storageIssue: null });
}, 60_000);

test("a flush that never ends does not hold the sharing of another torrent's files", async () => {
  await using stuck = await peer(length, "Stuck.mkv");
  await using film = await peer(length, "Film.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  for (const { id, magnet } of [film, stuck]) {
    // biome-ignore lint/performance/noAwaitInLoops: The stuck flush begins once the film is there.
    success(await client.torrents.post({ paused: false, source: magnet }));
    await seeds(client, id);
  }
  await waitFor(
    () => verifiedRecords(app.directory, film.id),
    (files) => files.length === 1,
    30_000,
  );
  await flushesStart(app, (paths) => paths.some((path) => path.endsWith("Stuck.mkv")));
  const target = await reuseTorrent(app.directory, [{ bytes: film.bytes, path: "Same film.mkv" }]);
  const input = {
    destinationId: "default",
    files: [{ index: 0, sourcePath: film.filename }],
    operationId: crypto.randomUUID(),
    paused: false,
    sourceId: film.id,
    torrent: target.torrent,
  };
  await answersIn(20_000, async () => {
    expect(success(await client.torrents.reuse.post(input)).id).toBe(target.id);
  });
  await answersIn(2000, async () => {
    expect(success(await client.torrents.reuse.post(input)).id).toBe(target.id);
  });
}, 120_000);
