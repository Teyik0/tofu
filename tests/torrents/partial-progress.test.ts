import { expect, test } from "bun:test";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { openDatabase } from "../helpers/database";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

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

test("a paused torrent saved by an earlier version counts its selected files, without a new write", async () => {
  await using seed = await application();
  const torrent = await seededSeason(seed, episodes(105));
  await using app = await application();
  let server = await app.start();
  await addPartial(server.client, torrent);
  await seeding(server.client, torrent);
  success(await server.client.torrents({ id: torrent.id }).pause.post());
  await server.stop();
  using database = openDatabase(app.directory);
  const saved = () =>
    database
      .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
      .get(torrent.id)?.value ?? "{}";
  const { detail, ...entry } = JSON.parse(saved());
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
  await Bun.sleep(6000);
  expect(saved()).toBe(planted);
}, 60_000);
