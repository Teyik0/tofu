import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { versionedPeer } from "../helpers/hybrid-peer";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { torrentFile } from "../helpers/torrent-files";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

const episodes = {
  "Episode 1.mkv": Buffer.alloc(70_000, 5),
  "Episode 2.mkv": Buffer.alloc(70_000, 6),
};
const first = "Episode 1.mkv";
const second = "Episode 2.mkv";
const foreign = Buffer.alloc(60_000, 9);
const refusal = {
  error: { status: 409, value: { detail: expect.stringContaining(`Season/${second}`) } },
};

const detailOf = async (client: Client, id: string) => success(await client.torrents({ id }).get());

const prioritize = async (client: Client, id: string, index: number, priority: "normal" | "skip") =>
  await client
    .torrents({ id })
    .files({ index: String(index) })
    .put({ priority });

const downloaded = async (client: Client, id: string, index: number) =>
  await waitFor(
    async () => await detailOf(client, id),
    ({ files }) => files[index]?.progress === 1,
  );

async function replaceFile(path: string, bytes: Uint8Array) {
  await Bun.write(`${path}.new`, bytes);
  await rename(`${path}.new`, path);
}

const contentOf = async (path: string) => Buffer.from(await Bun.file(path).bytes());

test("ticking a file never writes over one that Tofu did not create", async () => {
  await using seed = await application();
  const source = await seededSeason(seed, episodes);
  await using app = await application();
  const { client } = await app.start();
  const path = join(app.downloadPath, "Season", second);
  success(await client.torrents.file.post({ file: source.file, paused: "true" }));
  success(await prioritize(client, source.id, 1, "skip"));
  success(await client.torrents({ id: source.id }).resume.post());
  await source.connect(client);
  await downloaded(client, source.id, 0);
  await replaceFile(path, foreign);

  expect(await prioritize(client, source.id, 1, "normal")).toMatchObject(refusal);
  success(await client.torrents({ id: source.id }).verify.post());
  expect(await prioritize(client, source.id, 1, "normal")).toMatchObject(refusal);
  expect((await detailOf(client, source.id)).files[1]?.priority).toBe("skip");
  expect(await contentOf(path)).toEqual(foreign);

  await replaceFile(path, episodes[second].subarray(0, 60_000));
  expect(await prioritize(client, source.id, 1, "normal")).toMatchObject(refusal);
  success(await client.torrents({ id: source.id }).verify.post());
  success(await prioritize(client, source.id, 1, "normal"));
  await source.connect(client);
  await downloaded(client, source.id, 1);
  expect(await contentOf(path)).toEqual(episodes[second]);
}, 60_000);

test("Verify accepts the unticked file of a hybrid torrent only when its own data matches", async () => {
  await using source = await versionedPeer("hybrid", {
    "a.bin": 40_000,
    "b.bin": 10_000,
    "c.bin": 20_000,
  });
  const { id } = source;
  await using app = await application();
  const { client } = await app.start();
  const { bytes = foreign, path = "" } = source.files[1] ?? {};
  const target = join(app.downloadPath, path);
  const other = Buffer.alloc(bytes.length, 9);
  const refused = {
    error: { status: 409, value: { detail: expect.stringContaining(path) } },
  };
  success(await client.torrents.file.post({ file: source.file, paused: "true" }));
  success(await prioritize(client, id, 1, "skip"));
  success(await client.torrents({ id }).resume.post());
  success(await client.torrents({ id }).peers.post({ peer: source.address }));
  await downloaded(client, id, 0);
  await downloaded(client, id, 2);

  await replaceFile(target, other);
  success(await client.torrents({ id }).verify.post());
  expect(await prioritize(client, id, 1, "normal")).toMatchObject(refused);
  expect(await contentOf(target)).toEqual(other);

  success(await client.torrents({ id }).pause.post());
  await replaceFile(target, bytes);
  expect(await prioritize(client, id, 1, "normal")).toMatchObject(refused);
  success(await client.torrents({ id }).verify.post());
  success(await prioritize(client, id, 1, "normal"));
  success(await client.torrents({ id }).resume.post());
  success(await client.torrents({ id }).peers.post({ peer: source.address }));
  await downloaded(client, id, 1);
  for (const file of source.files) {
    // biome-ignore lint/performance/noAwaitInLoops: One file is compared at a time.
    expect(await contentOf(join(app.downloadPath, file.path))).toEqual(Buffer.from(file.bytes));
  }
}, 60_000);

test("a file that Tofu opened is ticked again without a question", async () => {
  await using seed = await application();
  const source = await seededSeason(seed, episodes);
  await using app = await application();
  let { client, stop } = await app.start();
  const path = join(app.downloadPath, "Season", second);
  success(await client.torrents.file.post({ file: source.file, paused: "false" }));
  await waitFor(
    () => existsSync(path),
    (exists) => exists,
  );
  await waitFor(
    async () => await prioritize(client, source.id, 1, "skip"),
    ({ error }) => error === null,
  );
  success(await prioritize(client, source.id, 1, "normal"));
  await source.connect(client);
  await downloaded(client, source.id, 1);
  success(await prioritize(client, source.id, 1, "skip"));
  await stop();
  ({ client, stop } = await app.start());
  success(await prioritize(client, source.id, 1, "normal"));
  await waitFor(
    async () => await detailOf(client, source.id),
    ({ error, status }) => error === null && status !== "paused",
  );
  await downloaded(client, source.id, 1);
  expect(await contentOf(join(app.downloadPath, "Season", first))).toEqual(episodes[first]);
  expect(await contentOf(path)).toEqual(episodes[second]);
}, 60_000);

test("starting a torrent never writes over a file that Tofu did not create", async () => {
  await using seed = await application();
  const source = await seededSeason(seed, episodes);
  await using app = await application();
  let { client, stop } = await app.start();
  const path = join(app.downloadPath, "Season", second);
  success(await client.torrents.file.post({ file: source.file, paused: "false" }));
  await waitFor(
    () => existsSync(path),
    (exists) => exists,
  );
  success(await client.torrents({ id: source.id }).pause.post());
  await replaceFile(path, foreign);
  expect(await client.torrents({ id: source.id }).resume.post()).toMatchObject(refusal);
  expect(await contentOf(path)).toEqual(foreign);

  await rename(path, `${path}.kept`);
  success(await client.torrents({ id: source.id }).resume.post());
  await waitFor(
    () => existsSync(path),
    (exists) => exists,
  );
  await stop();
  await replaceFile(path, foreign);
  ({ client, stop } = await app.start());
  expect(
    await waitFor(
      async () => await detailOf(client, source.id),
      ({ storageIssue }) => storageIssue !== null,
    ),
  ).toMatchObject({
    error: expect.stringContaining("Tofu did not create the file"),
    storageIssue: { kind: "modified-files" },
  });
  expect(await contentOf(path)).toEqual(foreign);

  success(await client.torrents({ id: source.id }).repair.post());
  await source.connect(client);
  await downloaded(client, source.id, 1);
  expect(await contentOf(path)).toEqual(episodes[second]);
}, 60_000);

const watchFolder = async (client: Client, downloadPath: string) =>
  success(
    await client.destinations({ id: "default" }).put({
      autoAddTorrentFiles: true,
      deleteTorrentFileAfterAdd: true,
      downloadPath,
      name: "Downloads",
    }),
  );

const added = async (client: Client, id: string) =>
  await waitFor(
    async () => await client.torrents({ id }).get(),
    ({ error }) => error === null,
    20_000,
  );

test("a downloaded .torrent file that belongs to the library is added but not deleted", async () => {
  const inner = await torrentFile("Inner.mkv");
  const bytes = Buffer.from(await inner.file.arrayBuffer());
  await using source = await peer(undefined, "Inner.torrent", { bytes });
  await using app = await application();
  const { client } = await app.start();
  await watchFolder(client, app.downloadPath);
  success(
    await client.torrents.post({ destinationId: "default", paused: false, source: source.magnet }),
  );
  await added(client, inner.id);
  await Bun.sleep(1000);
  expect(existsSync(join(app.downloadPath, "Inner.torrent"))).toBe(true);
}, 60_000);

test("a .torrent file is deleted after adding, unless another file took its place", async () => {
  const [same, replaced] = await Promise.all([torrentFile("Same.mkv"), torrentFile("Other.mkv")]);
  await using app = await application({
    entry: "tests/helpers/servers/replaced-source-server.ts",
  });
  const { client } = await app.start();
  await watchFolder(client, app.downloadPath);
  const deleted = join(app.downloadPath, "Same.torrent");
  const kept = join(app.downloadPath, "Replaced.torrent");
  await Promise.all([Bun.write(deleted, same.file), Bun.write(kept, replaced.file)]);
  await Promise.all([added(client, same.id), added(client, replaced.id)]);
  await waitFor(
    () => existsSync(deleted),
    (exists) => !exists,
  );
  await Bun.sleep(1000);
  expect(await Bun.file(kept).text()).toBe("Another file of the user");
}, 60_000);

test("an opened .torrent file is deleted after adding, unless it changed or is in the library", async () => {
  const [same, replaced, inner] = await Promise.all([
    torrentFile("Same.mkv"),
    torrentFile("Other.mkv"),
    torrentFile("Inner.mkv"),
  ]);
  const bytes = Buffer.from(await inner.file.arrayBuffer());
  await using source = await peer(undefined, "Inner.torrent", { bytes });
  await using app = await application({
    entry: "tests/helpers/servers/opened-torrent-server.ts",
  });
  const replies: unknown[] = [];
  const { child, client } = await app.start({ onMessage: (message) => replies.push(message) });
  const request = async (message: { accept: string } | { stage: string }) => {
    const count = replies.length;
    child.send(message);
    await waitFor(
      () => replies.length,
      (length) => length > count,
    );
    return String(replies.at(-1));
  };
  const open = async (path: string) => await request({ stage: pathToFileURL(path).href });
  success(await client.settings.patch({ deleteTorrentFileAfterAdd: true }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await downloaded(client, source.id, 0);
  const owned = join(app.downloadPath, "Inner.torrent");
  const deleted = join(app.directory, "Same.torrent");
  const kept = join(app.directory, "Replaced.torrent");
  await Promise.all([Bun.write(deleted, same.file), Bun.write(kept, replaced.file)]);

  await request({ accept: await open(deleted) });
  const opened = await open(kept);
  await replaceFile(kept, Buffer.from("Another file of the user"));
  await request({ accept: opened });
  await request({ accept: await open(owned) });

  await Promise.all([same, replaced, inner].map(async ({ id }) => await detailOf(client, id)));
  expect(existsSync(deleted)).toBe(false);
  expect(await Bun.file(kept).text()).toBe("Another file of the user");
  expect(await contentOf(owned)).toEqual(bytes);
}, 60_000);
