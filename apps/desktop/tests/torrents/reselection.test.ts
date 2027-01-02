import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { rm, utimes } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { ownedFiles } from "../helpers/storage";

const size = 1024 * 1024;
const preparing = "This file is still being prepared. Try again in a moment.";
const heldServer = "tests/helpers/servers/held-selection-server.ts";

async function finishedDownload(seed: Awaited<ReturnType<typeof application>>, fill: number) {
  const season = await seededSeason(seed, {
    "Episode 1.mkv": Buffer.alloc(size, fill),
    "Episode 2.mkv": Buffer.alloc(size, fill + 1),
  });
  const { id } = season;
  const app = await application({ entry: heldServer });
  const folder = join(app.downloadPath, "Season");
  const path = join(folder, "Episode 1.mkv");
  const parts = join(folder, `.zigtorrent-${id}.parts`);
  const held = join(app.directory, "state", "held-selection");
  const answers = join(app.directory, "state", "held-answers");
  let server = await app.start();
  const torrent = () => server.client.torrents({ id });
  const modified = () => lstatSync(path).mtimeMs;
  const prioritize = async (priority: "normal" | "skip", index = "0") =>
    success(await torrent().files({ index }).put({ priority }));
  const stream = async () =>
    await torrent()
      .files({ index: "0" })
      .stream({ name: "Episode 1.mkv" })
      .get({ headers: { range: "bytes=0-1023" } });
  const play = async () => (await stream()).status;
  const playPrepared = async () => {
    const { status } = await waitFor(
      stream,
      ({ error }) => !JSON.stringify(error?.value ?? null).includes(preparing),
    );
    return status;
  };
  const settled = async () =>
    await waitFor(
      async () => success(await torrent().get()),
      ({ error, status }) => error !== null || status === "seeding",
    );
  const records = () => JSON.parse(ownedFiles(app.directory, id)?.files ?? "[]") as object[];

  success(await server.client.torrents.file.post({ file: season.file, paused: "true" }));
  await prioritize("skip", "1");
  success(await torrent().resume.post());
  await season.connect(server.client);
  expect(await settled()).toMatchObject({ error: null, status: "seeding" });
  expect(await play()).toBe(206);
  return {
    asked: () => lstatSync(answers, { throwIfNoEntry: false })?.size ?? 0,
    disconnect: season.disconnect,
    hold: async () => await Bun.write(held, ""),
    kill: async () => await server.kill(),
    modified,
    path,
    play,
    playPrepared,
    prioritize,
    records,
    release: async () => await rm(held, { force: true }),
    restart: async () => {
      server = await app.start();
    },
    settled,
    stop: async () => await server.stop(),
    torrent,
    [Symbol.asyncDispose]: app[Symbol.asyncDispose].bind(app),
    async untick() {
      await prioritize("skip");
      await waitFor(
        () => lstatSync(parts, { throwIfNoEntry: false })?.size ?? 0,
        (length) => length >= size,
      );
    },
    written: () => existsSync(answers) && readFileSync(answers, "utf8").endsWith("!"),
  };
}

type Download = Awaited<ReturnType<typeof finishedDownload>>;

const recorded = (mtimeMs: number) => [
  { complete: true, mtimeMs, path: "Season/Episode 1.mkv", verified: true },
];

test("a finished file of an unfinished pack of 65 files is unticked and ticked again", async () => {
  await using seed = await application();
  const episodes = Array.from({ length: 65 }, (_, position) => [
    `Episode ${position + 1}.mkv`,
    Buffer.alloc(position < 64 ? 16_384 : 5 * size, position + 1),
  ]);
  const season = await seededSeason(seed, Object.fromEntries(episodes));
  await using app = await application();
  const { client } = await app.start();
  const torrent = client.torrents({ id: season.id });
  const detail = async () => success(await torrent.get());
  success(await client.settings.patch({ downloadLimit: size / 2 }));
  success(await client.torrents.file.post({ file: season.file, paused: "false" }));
  await season.connect(client);
  const { files } = await waitFor(detail, (pack) =>
    pack.files.some(({ length, progress }) => length === 16_384 && progress === 1),
  );
  const index = `${files.find(({ length, progress }) => length === 16_384 && progress === 1)?.index}`;
  success(await torrent.files({ index }).put({ priority: "skip" }));
  success(await torrent.files({ index }).put({ priority: "normal" }));
  expect(await detail()).toMatchObject({ completedAt: null, error: null });
  success(await client.settings.patch({ downloadLimit: 0 }));
  const finished = await waitFor(detail, ({ status }) => status === "seeding", 60_000);
  expect(finished).toMatchObject({ error: null, progress: 1 });
}, 90_000);

test.each([
  { fill: 111, paused: false, state: "runs" },
  { fill: 113, paused: true, state: "is paused" },
])(
  "a finished file unticked and ticked again while its torrent $state stays usable",
  async ({ fill, paused }) => {
    await using seed = await application();
    await using download = await finishedDownload(seed, fill);
    const before = download.modified();
    await download.untick();
    if (paused) {
      success(await download.torrent().pause.post());
    }
    await download.prioritize("normal");
    if (paused) {
      success(await download.torrent().resume.post());
    }
    expect(await download.settled()).toMatchObject({ error: null, status: "seeding" });
    expect(await download.playPrepared()).toBe(206);
    expect(await download.settled()).toMatchObject({ error: null, status: "seeding" });
    await waitFor(download.records, (files) => files.length === 1);
    await download.stop();
    expect(download.modified()).toBe(before);
    expect(download.records()).toMatchObject(recorded(before));

    await Bun.write(download.path, Buffer.alloc(size, 9));
    await download.restart();
    const changed = await waitFor(
      async () => {
        await download.play();
        return success(await download.torrent().get());
      },
      ({ storageIssue }) => storageIssue !== null,
    );
    expect(changed).toMatchObject({ status: "error", storageIssue: { kind: "modified-files" } });
  },
  90_000,
);

test.each([
  {
    end: ({ torrent }: Download) => torrent().pause.post(),
    fill: 123,
    how: "pausing the torrent",
  },
  {
    end: ({ torrent }: Download) => torrent().delete({ deleteFiles: false }),
    fill: 125,
    how: "removing the torrent",
  },
  { end: ({ stop }: Download) => stop(), fill: 127, how: "quitting Tofu" },
])(
  "$how during a long write of a ticked file does not wait for its end",
  async ({ end, fill }) => {
    await using seed = await application();
    await using download = await finishedDownload(seed, fill);
    await download.untick();
    await download.hold();
    await download.prioritize("normal");
    await waitFor(download.asked, (count) => count > 2);
    const started = performance.now();
    const answer = await end(download);
    expect(performance.now() - started).toBeLessThan(5000);
    if (answer) {
      success<unknown>(answer);
    }
    const asked = download.asked();
    await Bun.sleep(1000);
    expect(download.asked()).toBe(asked);
  },
  60_000,
);

test("storage checks during a long write of a ticked file wait for its end", async () => {
  await using seed = await application();
  await using download = await finishedDownload(seed, 115);
  await download.untick();
  await download.hold();
  await download.prioritize("normal");
  const end = Date.now() + 23_000;
  while (Date.now() < end) {
    // biome-ignore lint/performance/noAwaitInLoops: The date moves on as it does during a long write.
    await utimes(download.path, new Date(), new Date());
    await Bun.sleep(500);
  }
  expect(success(await download.torrent().get())).toMatchObject({
    error: null,
    storageIssue: null,
  });
  await download.release();
  await waitFor(download.records, (files) => files.length === 1);
  expect(await download.settled()).toMatchObject({ error: null, status: "seeding" });
  expect(await download.play()).toBe(206);
  await download.stop();
  expect(download.records()).toMatchObject(recorded(download.modified()));
}, 90_000);

test.each([
  { changed: false, ending: "stopped", fill: 117 },
  { changed: false, ending: "killed", fill: 119 },
  { changed: true, ending: "stopped", fill: 121 },
] as const)(
  "Tofu $ending before the record of a ticked file checks its data again, changed: $changed",
  async ({ changed, ending, fill }) => {
    await using seed = await application();
    await using download = await finishedDownload(seed, fill);
    await download.untick();
    await download.hold();
    await download.prioritize("normal");
    await waitFor(download.written, (written) => written);
    await (ending === "killed" ? download.kill() : download.stop());
    expect(download.records()).toEqual(
      ending === "killed" ? [] : [expect.objectContaining({ complete: true, size })],
    );
    expect(download.records()).not.toMatchObject([{ verified: true }]);
    if (changed) {
      await Bun.write(download.path, Buffer.alloc(size, 9));
      await download.disconnect();
    }
    await download.release();
    await download.restart();
    const restarted = await download.settled();
    if (changed) {
      expect(restarted).toMatchObject({
        status: "error",
        storageIssue: { kind: "modified-files" },
      });
    } else {
      expect(restarted).toMatchObject({ error: null, status: "seeding", storageIssue: null });
      expect(await download.play()).toBe(206);
    }
  },
  90_000,
);
