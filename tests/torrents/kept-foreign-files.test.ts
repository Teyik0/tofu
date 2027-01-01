import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];
type Source = Awaited<ReturnType<typeof peer>>;

const length = 256 * 1024;
const piece = 16_384;
const packLength = 4 * piece;

async function detailOf(client: Client, id: string) {
  return success(await client.torrents({ id }).get());
}

async function addPaused(client: Client, torrent: Uint8Array | File) {
  const file =
    torrent instanceof File ? torrent : new File([new Uint8Array(torrent)], "source.torrent");
  success(await client.torrents.file.post({ file, paused: "true" }));
}

async function prioritize(client: Client, id: string, index: string, priority: "normal" | "skip") {
  success(
    await waitFor(
      async () => await client.torrents({ id }).files({ index }).put({ priority }),
      ({ status }) => status !== 409,
    ),
  );
}

async function blocked(client: Client, id: string, kind?: string) {
  return await waitFor(
    async () => await detailOf(client, id),
    (torrent) =>
      torrent.storageIssue !== null && (kind === undefined || torrent.storageIssue.kind === kind),
  );
}

function strangerBytes(source: Uint8Array, size: number) {
  return Buffer.alloc(
    size,
    source.map((byte) => 255 - byte),
  );
}

function addressOf({ magnet }: Source) {
  return new URL(magnet).searchParams.get("x.pe") ?? "";
}

async function complete(client: Client, id: string, address: string) {
  await waitFor(
    async () => (await client.torrents({ id }).peers.post({ peer: address })).status,
    (status) => status === 200,
    10_000,
  );
  return await waitFor(
    async () => await detailOf(client, id),
    (torrent) => torrent.status === "seeding" || torrent.storageIssue !== null,
    30_000,
  );
}

async function unpackedPack(
  app: Application,
  seed: Application,
  firstLength: number,
  secondLength: number,
) {
  const first = randomBytes(firstLength);
  const second = randomBytes(secondLength);
  const season = await seededSeason(
    seed,
    { "Episode 1.mkv": first, "Episode 2.mkv": second },
    "16384",
  );
  const { client } = await app.start();
  await addPaused(client, season.file);
  await prioritize(client, season.id, "1", "skip");
  success(await client.torrents({ id: season.id }).resume.post());
  await season.connect(client);
  await waitFor(
    async () => await detailOf(client, season.id),
    (torrent) => torrent.status === "seeding" && torrent.files[0]?.progress === 1,
    30_000,
  );
  await season.disconnect();
  success(await client.torrents({ id: season.id }).pause.post());
  await prioritize(client, season.id, "1", "normal");
  await waitFor(
    async () => await detailOf(client, season.id),
    (torrent) =>
      torrent.files[0]?.progress === 1 &&
      torrent.files[1]?.priority === "normal" &&
      (firstLength % piece !== 0 ||
        secondLength % piece !== 0 ||
        torrent.files[1]?.downloaded === 0),
    10_000,
  );
  return {
    client,
    first,
    folder: join(app.downloadPath, "Season"),
    season,
    second,
  };
}

test.each([
  { size: "same", bytes: length },
  { size: "smaller", bytes: length / 2 },
  { size: "larger", bytes: length * 2 },
])(
  "Locate and Verify keep a user's file of $size size untouched",
  async ({ size, bytes }) => {
    await using source = await peer(length, "Foreign.mkv");
    await using app = await application();
    const { client } = await app.start();
    await addPaused(client, source.torrentFile);
    const folder = join(app.directory, "foreign");
    await mkdir(folder, { recursive: true });
    const path = join(folder, source.filename);
    const userBytes = strangerBytes(source.bytes, bytes);
    await Bun.write(path, userBytes);
    const torrent = () => client.torrents({ id: source.id });

    const located = await torrent().locate.post({ downloadPath: folder });
    if (size === "larger") {
      expect(located.status).toBe(409);
      expect(await detailOf(client, source.id)).toMatchObject({
        downloaded: 0,
        status: "paused",
        storageIssue: null,
      });
      success(await torrent().resume.post());
      expect(await complete(client, source.id, addressOf(source))).toMatchObject({
        error: null,
        progress: 1,
        status: "seeding",
        storageIssue: null,
      });
      expect(await Bun.file(join(app.downloadPath, source.filename)).bytes()).toEqual(
        new Uint8Array(source.bytes),
      );
      expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(userBytes));
      return;
    }
    success(located);
    await blocked(client, source.id, "modified-files");
    expect((await torrent().resume.post()).status).toBe(409);
    await Bun.sleep(2500);
    expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(userBytes));

    success(await torrent().verify.post());
    await blocked(client, source.id, "modified-files");
    expect((await torrent().resume.post()).status).toBe(409);
    expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(userBytes));

    if (size === "same") {
      const moved = join(app.directory, "moved.mkv");
      await rename(path, moved);
      success(await torrent().verify.post());
      expect(await detailOf(client, source.id)).toMatchObject({
        error: null,
        storageIssue: null,
      });
      success(await torrent().resume.post());
      expect(await complete(client, source.id, addressOf(source))).toMatchObject({
        error: null,
        progress: 1,
        status: "seeding",
        storageIssue: null,
      });
      expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(source.bytes));
      expect(await Bun.file(moved).bytes()).toEqual(new Uint8Array(userBytes));
      return;
    }
    success(await torrent().repair.post());
    success(await torrent().resume.post());
    expect(await complete(client, source.id, addressOf(source))).toMatchObject({
      error: null,
      progress: 1,
      status: "seeding",
      storageIssue: null,
    });
    expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(source.bytes));
  },
  90_000,
);

test("Locate to an empty folder continues without Repair", async () => {
  await using source = await peer(length, "Empty.mkv");
  await using app = await application();
  const { client } = await app.start();
  await addPaused(client, source.torrentFile);
  const folder = join(app.directory, "empty");
  await mkdir(folder);
  const torrent = () => client.torrents({ id: source.id });
  success(await torrent().locate.post({ downloadPath: folder }));
  expect(await detailOf(client, source.id)).toMatchObject({ error: null, storageIssue: null });
  success(await torrent().resume.post());
  expect(await complete(client, source.id, addressOf(source))).toMatchObject({
    error: null,
    progress: 1,
    status: "seeding",
    storageIssue: null,
  });
  expect(await Bun.file(join(folder, source.filename)).bytes()).toEqual(
    new Uint8Array(source.bytes),
  );
}, 60_000);

test.each([{ foreign: true }, { foreign: false }])(
  "Locate keeps a pack stopped when a user's file takes an empty file (foreign: $foreign)",
  async ({ foreign }) => {
    await using seed = await application();
    await using app = await application();
    const { client, first, second, season, folder } = await unpackedPack(
      app,
      seed,
      packLength,
      packLength,
    );
    const moved = join(app.directory, "found");
    const movedFolder = join(moved, "Season");
    await mkdir(movedFolder, { recursive: true });
    await rename(join(folder, "Episode 1.mkv"), join(movedFolder, "Episode 1.mkv"));
    const userPath = join(movedFolder, "Episode 2.mkv");
    const userBytes = strangerBytes(second, packLength);
    const torrent = () => client.torrents({ id: season.id });
    if (foreign) {
      await Bun.write(userPath, userBytes);
    }
    success(await torrent().locate.post({ downloadPath: moved }));
    if (foreign) {
      await blocked(client, season.id, "modified-files");
      expect((await torrent().resume.post()).status).toBe(409);
      await Bun.sleep(2500);
      expect(await Bun.file(userPath).bytes()).toEqual(new Uint8Array(userBytes));
      return;
    }
    expect(await detailOf(client, season.id)).toMatchObject({ error: null, storageIssue: null });
    success(await torrent().resume.post());
    await season.connect(client);
    const completed = await waitFor(
      async () => await detailOf(client, season.id),
      ({ status, storageIssue }) => status === "seeding" || storageIssue !== null,
      30_000,
    );
    expect(completed).toMatchObject({
      error: null,
      progress: 1,
      status: "seeding",
      storageIssue: null,
    });
    expect(await Bun.file(join(movedFolder, "Episode 1.mkv")).bytes()).toEqual(
      new Uint8Array(first),
    );
    expect(await Bun.file(join(movedFolder, "Episode 2.mkv")).bytes()).toEqual(
      new Uint8Array(second),
    );
  },
  90_000,
);

test("Locate keeps a pack stopped when its files share a piece", async () => {
  await using seed = await application();
  await using app = await application();
  const firstLength = 3 * piece + piece / 2;
  const secondLength = 2 * piece + piece / 4;
  const { client, second, season, folder } = await unpackedPack(
    app,
    seed,
    firstLength,
    secondLength,
  );
  const moved = join(app.directory, "found");
  const movedFolder = join(moved, "Season");
  await mkdir(movedFolder, { recursive: true });
  await rename(join(folder, "Episode 1.mkv"), join(movedFolder, "Episode 1.mkv"));
  const userPath = join(movedFolder, "Episode 2.mkv");
  const userBytes = strangerBytes(second, secondLength);
  await Bun.write(userPath, userBytes);
  const torrent = () => client.torrents({ id: season.id });
  success(await torrent().locate.post({ downloadPath: moved }));
  await blocked(client, season.id, "modified-files");
  expect((await torrent().resume.post()).status).toBe(409);
  await Bun.sleep(2500);
  expect(await Bun.file(userPath).bytes()).toEqual(new Uint8Array(userBytes));
}, 90_000);

test("Verify keeps a pack stopped when a user's file lies at its empty file", async () => {
  await using seed = await application();
  await using app = await application();
  const { client, first, season } = await unpackedPack(app, seed, packLength, packLength);
  const folder = join(app.downloadPath, "Season");
  const firstPath = join(folder, "Episode 1.mkv");
  const secondPath = join(folder, "Episode 2.mkv");
  const away = join(app.directory, "first.away");
  const torrent = () => client.torrents({ id: season.id });
  await rename(firstPath, away);
  expect((await torrent().resume.post()).status).toBe(409);
  await blocked(client, season.id, "missing-files");
  await rename(away, firstPath);
  const userBytes = strangerBytes(first, packLength);
  await Bun.write(secondPath, userBytes);
  success(await torrent().verify.post());
  await blocked(client, season.id);
  expect((await torrent().resume.post()).status).toBe(409);
  await Bun.sleep(2500);
  expect(await Bun.file(secondPath).bytes()).toEqual(new Uint8Array(userBytes));
}, 90_000);
