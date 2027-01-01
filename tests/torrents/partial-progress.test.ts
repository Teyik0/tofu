import { expect, test } from "bun:test";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { openDatabase } from "../helpers/database";
import { storedTorrent } from "../helpers/double-claim";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { damageFile } from "../helpers/storage";

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];
type Season = Awaited<ReturnType<typeof seededSeason>>;

const size = 70_000;
const firstPieces = 81_920;

const episodes = (fill: number, length = size) => ({
  "Episode 1.mkv": Buffer.alloc(length, fill),
  "Episode 2.mkv": Buffer.alloc(length, fill + 1),
});

const detailOf = async (client: Client, { id }: Season) =>
  success(await client.torrents({ id }).get());

const listed = async (client: Client, { id }: Season) =>
  success(await client.state.get()).torrents.find((torrent) => torrent.id === id);

const prioritize = async (
  client: Client,
  { id }: Season,
  index: string,
  priority: "normal" | "skip",
) => success(await client.torrents({ id }).files({ index }).put({ priority }));

async function addPartial(client: Client, torrent: Season) {
  success(await client.torrents.file.post({ file: torrent.file, paused: "true" }));
  await prioritize(client, torrent, "1", "skip");
  success(await client.torrents({ id: torrent.id }).resume.post());
  await torrent.connect(client);
}

const seeding = async (client: Client, torrent: Season) =>
  await waitFor(
    async () => await detailOf(client, torrent),
    ({ error, status }) => error !== null || status === "seeding",
  );

const partial = {
  downloaded: firstPieces,
  error: null,
  eta: null,
  length: 2 * size,
  progress: 1,
  selected: { downloaded: size, length: size },
};

test("progress counts the selected files, also when the selection changes after completion", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(101));
  await using app = await application();
  const { client } = await app.start();
  await addPartial(client, torrent);
  expect(await seeding(client, torrent)).toMatchObject(partial);
  expect(await listed(client, torrent)).toMatchObject(partial);

  await torrent.disconnect();
  await prioritize(client, torrent, "0", "skip");
  expect(await detailOf(client, torrent)).toMatchObject({
    ...partial,
    progress: firstPieces / (2 * size),
    selected: { downloaded: 0, length: 0 },
  });

  await prioritize(client, torrent, "0", "normal");
  await prioritize(client, torrent, "1", "normal");
  expect(await detailOf(client, torrent)).toMatchObject({
    ...partial,
    progress: firstPieces / (2 * size),
    selected: { downloaded: firstPieces, length: 2 * size },
  });
  await torrent.connect(client);
  const whole = { downloaded: 2 * size, length: 2 * size };
  await waitFor(
    async () => await detailOf(client, torrent),
    ({ downloaded, status }) => downloaded === whole.downloaded && status === "seeding",
  );
  expect(await listed(client, torrent)).toMatchObject({ ...whole, progress: 1, selected: whole });

  await prioritize(client, torrent, "1", "skip");
  expect(await listed(client, torrent)).toMatchObject({ ...partial, ...whole });
}, 60_000);

test("the time left counts only the selected files", async () => {
  const length = 1024 * 1024;
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(103, length));
  await using app = await application();
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 128 * 1024 }));
  await addPartial(client, torrent);
  const active = await waitFor(
    async () => await detailOf(client, torrent),
    ({ downloadSpeed, eta, selected }) =>
      downloadSpeed > 0 && eta !== null && selected.downloaded > 0,
  );
  const { downloaded } = active.selected;
  expect(active.selected.length).toBe(length);
  expect(active.progress).toBeCloseTo(downloaded / length, 6);
  expect((active.eta ?? 0) * active.downloadSpeed).toBeCloseTo(length - downloaded, 0);
}, 60_000);

test("a paused torrent saved by an earlier version counts its selected files", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(105));
  await using app = await application();
  let server = await app.start();
  await addPartial(server.client, torrent);
  await seeding(server.client, torrent);
  success(await server.client.torrents({ id: torrent.id }).pause.post());
  await server.stop();
  using database = openDatabase(app.directory);
  const { value } = database
    .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
    .get(torrent.id) ?? { value: "{}" };
  const { detail, ...entry } = JSON.parse(value);
  const { selected, ...earlier } = detail;
  expect(selected).toEqual(partial.selected);
  const planted = JSON.stringify({
    ...entry,
    completion: "announced",
    detail: { ...earlier, progress: firstPieces / (2 * size) },
  });
  database.run("UPDATE torrents SET value = ? WHERE id = ?", [planted, torrent.id]);

  server = await app.start();
  expect(await listed(server.client, torrent)).toMatchObject({ ...partial, status: "paused" });
}, 60_000);

test.each([
  { edited: true, ending: "Pause" },
  { edited: true, ending: "a quit" },
  { edited: false, ending: "a quit" },
])(
  "a pack stopped by $ending right after a file finished protects that file (edited: $edited)",
  async ({ edited, ending }) => {
    const length = 1_048_576;
    await using seed = await application();
    const torrent = await seededSeason(seed, {
      "Episode 1.mkv": Buffer.alloc(length, 1),
      "Episode 2.mkv": Buffer.alloc(8 * length, 2),
    });
    await using app = await application();
    let server = await app.start();
    const recorded = () =>
      JSON.parse(storedTorrent(app.directory, torrent.id).value).storageFiles ?? [];
    success(await server.client.settings.patch({ downloadLimit: length / 32 }));
    success(await server.client.torrents.file.post({ file: torrent.file, paused: "false" }));
    await torrent.connect(server.client);
    await waitFor(recorded, (files) => files.length > 0, 30_000);
    expect(recorded()).toMatchObject([{ complete: false, path: "Season/Episode 1.mkv" }]);
    success(await server.client.settings.patch({ downloadLimit: length }));
    await waitFor(
      async () => await detailOf(server.client, torrent),
      ({ files }) => files[0]?.progress === 1,
      30_000,
    );
    if (ending === "Pause") {
      success(await server.client.torrents({ id: torrent.id }).pause.post());
    } else {
      await server.stop();
    }
    expect(recorded()[0]).toMatchObject({ complete: true, size: length });

    const path = join(app.downloadPath, "Season", "Episode 1.mkv");
    if (edited) {
      await Bun.sleep(100);
      await damageFile(path, 5);
    }
    const kept = Buffer.from(await Bun.file(path).bytes());
    if (ending === "Pause") {
      await server.client.torrents({ id: torrent.id }).resume.post();
    } else {
      server = await app.start();
    }
    success(await server.client.settings.patch({ downloadLimit: 0 }));
    if (edited) {
      const stopped = await waitFor(
        async () => await detailOf(server.client, torrent),
        ({ storageIssue }) => storageIssue !== null,
      );
      expect(stopped.storageIssue?.kind).toBe("modified-files");
    } else {
      await torrent.connect(server.client);
      expect(await seeding(server.client, torrent)).toMatchObject({ error: null, progress: 1 });
    }
    expect(kept.equals(await Bun.file(path).bytes())).toBe(true);
  },
  90_000,
);
