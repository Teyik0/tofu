import { expect, test } from "bun:test";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { container, containerServer, pairWith } from "../helpers/container";
import { paddedV1, versionedPeer } from "../helpers/hybrid-peer";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import {
  completedSeconds,
  contents,
  finished,
  pieceLength,
  resumeFolder,
  runningProgram,
  saved,
  sources,
} from "../helpers/qbittorrent";
import { damageSilently, verifiedRecords } from "../helpers/storage";
import { webhookReceiver } from "../helpers/webhook-receiver";

const engineProgress = /\.zigtorrent-[\da-f]+\.parts$/u;

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

async function status(client: Client) {
  return success(await client.imports.qbittorrent.get());
}

async function imported(client: Client) {
  return await waitFor(
    () => status(client),
    ({ report }) => report?.finished === true,
    60_000,
  );
}

async function checked(client: Client) {
  return await waitFor(
    () => status(client),
    ({ report, waiting }) => report?.finished !== false && waiting === 0,
  );
}

async function userFiles(folder: string, engineFiles: number) {
  const all = await contents(folder);
  const files = all.filter(({ name }) => !engineProgress.test(name));
  expect(all.length - files.length).toBe(engineFiles);
  return files;
}

async function torrent(client: Client, { id }: { id: string }) {
  return success(await client.torrents({ id }).get());
}

test("an import seeds finished torrents, checks the others and changes no file", async () => {
  const source = await sources([
    "Original.mkv",
    "Stopped.mkv",
    "Partial.mkv",
    "Damaged.mkv",
    "Touched.mkv",
    "Missing.mkv",
    "Left.mkv",
  ]);
  const renamed = source("Original.mkv");
  const stopped = source("Stopped.mkv");
  const partial = source("Partial.mkv");
  const damaged = source("Damaged.mkv");
  const touched = source("Touched.mkv");
  const missing = source("Missing.mkv");
  const left = source("Left.mkv");
  await using app = await application();
  const media = join(app.directory, "media");
  const start = new Uint8Array(partial.bytes.length);
  start.set(partial.bytes.subarray(0, pieceLength));
  await Promise.all([
    finished(join(media, "New name.mkv"), renamed.bytes),
    finished(join(media, "Stopped.mkv"), stopped.bytes),
    finished(join(media, "Partial.mkv"), start),
    finished(join(media, "Damaged.mkv"), new Uint8Array(damaged.bytes.length)),
    finished(join(media, "Touched.mkv"), touched.bytes, completedSeconds + 3600),
    finished(join(media, "Left.mkv"), left.bytes),
  ]);
  const profile = join(app.directory, "qBittorrent");
  const unknownId = "a".repeat(40);
  await resumeFolder(profile, [
    saved(renamed, {
      download_rate_limit: 2048,
      mapped_files: ["New name.mkv"],
      "qBt-category": "films",
      "qBt-ratioLimit": 9000,
      "qBt-tags": ["été", "4K"],
      trackers: [["http://127.0.0.1:9/announce?passkey=secret"], ["not a tracker"]],
    }),
    saved(stopped, { auto_managed: 0, paused: 1 }),
    saved(partial, { pieces: Buffer.from([1, 0, 0]) }),
    saved(damaged),
    saved(touched),
    saved(missing),
    saved(left),
    { id: unknownId, pieces: 0, savePath: "/downloads", torrentFile: null },
  ]);
  const { client } = await app.start();
  const before = [await contents(profile), await contents(media)];
  const input = {
    closed: false,
    folder: profile,
    replacements: [{ from: "/downloads", to: media }],
  };
  const preview = success(
    await client.imports.qbittorrent.preview.post({
      folder: input.folder,
      replacements: input.replacements,
    }),
  );
  const torrents = preview.torrents
    .filter(({ id }) => id !== left.id && id !== unknownId)
    .map(({ sourceId }) => sourceId);
  success(await client.imports.qbittorrent.post({ ...input, torrents }));

  const { report } = await imported(client);
  expect(report).toMatchObject({
    done: 6,
    found: 8,
    imported: 5,
    known: 0,
    leftOut: 1,
    notImported: [
      { magnet: `magnet:?xt=urn:btih:${unknownId}`, name: unknownId },
      { name: "Missing.mkv", paths: ["Missing.mkv"], reason: "These files are missing." },
    ],
    stopped: false,
    total: 6,
  });
  const after = await checked(client);
  expect(after.failed.map(({ id }) => id)).toEqual([damaged.id]);
  expect(after.resumable).toBe(2);
  expect([await contents(profile), await userFiles(media, 1)]).toEqual(before);

  const seeding = await waitFor(
    () => torrent(client, renamed),
    (current) => current.status === "seeding",
  );
  expect(seeding).toMatchObject({
    completedAt: completedSeconds * 1000,
    downloadLimit: 2048,
    files: [{ name: "New name.mkv", progress: 1 }],
    ratio: 5000 / renamed.bytes.length,
    seeding: { inactiveMinutes: null, minutes: null, ratio: 9 },
    tags: ["été", "4K"],
    uploaded: 5000,
  });
  const { trackers } = success(await client.torrents({ id: renamed.id }).host.get());
  expect(trackers.map(({ url }) => url)).toEqual(["http://127.0.0.1:9/announce?passkey=secret"]);
  const state = success(await client.state.get());
  expect(state.destinations.find(({ id }) => id === seeding.categoryId)?.name).toBe("films");
  expect(state.torrents.map(({ id }) => id)).not.toContain(left.id);
  expect(await torrent(client, stopped)).toMatchObject({ progress: 1, status: "paused" });
  expect(await torrent(client, touched)).toMatchObject({ progress: 1, status: "paused" });
  const unfinished = await torrent(client, partial);
  expect(unfinished.status).toBe("paused");
  expect(unfinished.downloaded).toBe(pieceLength);
  const refused = await client.torrents({ id: damaged.id }).delete({ deleteFiles: true });
  expect(refused.status).toBe(409);
  expect(await Bun.file(join(media, "Damaged.mkv")).exists()).toBe(true);

  expect(success(await client.imports.qbittorrent.resume.post())).toEqual({
    refused: 0,
    resumed: 2,
  });
  await waitFor(
    () => torrent(client, touched),
    (current) => current.status === "seeding",
  );
  expect((await status(client)).resumable).toBe(0);

  success(await client.imports.qbittorrent.post({ ...input, torrents }));
  const again = await imported(client);
  expect(again.report?.imported).toBe(0);
  expect(new Set(again.report?.notImported.map(({ reason }) => reason))).toEqual(
    new Set([
      "qBittorrent has no metadata for this torrent yet. Copy its magnet link, which names no tracker, and add it in Tofu.",
      "This torrent is already in your library.",
      "These files are missing.",
    ]),
  );
  success(await client.imports.qbittorrent.post({ ...input, torrents: [left.id] }));
  expect((await imported(client)).report).toMatchObject({ found: 8, imported: 1, known: 5 });
}, 60_000);

test("a finished v1 torrent whose padding files share a name is imported without padding", async () => {
  await using hybrid = await versionedPeer("hybrid", {
    "a.bin": 40_000,
    "b.bin": 40_000,
    "c.bin": 5,
  });
  const padded = paddedV1(hybrid.torrentFile);
  await using app = await application();
  const media = join(app.directory, "media");
  await Promise.all(hybrid.files.map(({ bytes, path }) => finished(join(media, path), bytes)));
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [{ ...padded, pieces: 7, savePath: media }]);
  let server = await app.start();
  const before = await contents(media);
  success(
    await server.client.imports.qbittorrent.post({
      closed: false,
      folder: profile,
      replacements: [],
      torrents: [padded.id],
    }),
  );
  const after = await checked(server.client);
  expect(after).toMatchObject({ failed: [], report: { imported: 1, notImported: [] } });
  const seeds = async () =>
    await waitFor(
      () => torrent(server.client, padded),
      (current) => current.status === "seeding",
    );
  await seeds();
  await server.stop();
  server = await app.start();
  await seeds();
  expect(await contents(media)).toEqual(before);
}, 60_000);

test.each(["on disk", "foreign", "absent"])(
  "a finished torrent with an unselected file (%s) is imported and seeds after a restart",
  async (state) => {
    await using source = await versionedPeer("v1", { "a.bin": 40_000, "b.bin": 40_000 });
    await using app = await application();
    const media = join(app.directory, "media");
    const [own, other] = source.files.map(({ bytes, path }) => ({
      bytes: Buffer.from(bytes),
      path: join(media, path),
    }));
    const unselected = state === "foreign" ? Buffer.alloc(40_000, 9) : other?.bytes;
    await finished(own?.path ?? "", own?.bytes ?? Buffer.alloc(0));
    if (state !== "absent") {
      await finished(other?.path ?? "", unselected ?? Buffer.alloc(0));
    }
    const before = await contents(media);
    const profile = join(app.directory, "profile");
    const { id, torrentFile } = source;
    const fields = { file_priority: [1, 0] };
    await resumeFolder(profile, [{ fields, id, pieces: 5, savePath: media, torrentFile }]);
    let server = await app.start();
    success(
      await server.client.imports.qbittorrent.post({
        closed: false,
        folder: profile,
        replacements: [],
        torrents: [id],
      }),
    );
    expect(await checked(server.client)).toMatchObject({ failed: [], report: { imported: 1 } });
    success(await server.client.torrents({ id }).resume.post());
    success(await server.client.torrents({ id }).peers.post({ peer: source.address }));
    const seeds = async () =>
      await waitFor(
        () => torrent(server.client, source),
        ({ error, status: current }) => current === "seeding" || error !== null,
      );
    expect(await seeds()).toMatchObject({ error: null, status: "seeding" });
    await server.stop();
    server = await app.start();
    expect(await seeds()).toMatchObject({ error: null, status: "seeding" });
    const kept = (await contents(media)).filter(({ name }) => !name.endsWith(".parts"));
    expect(kept.map(({ hash, name }) => [name, hash])).toEqual(
      before.map(({ hash, name }) => [name, hash]),
    );
  },
  60_000,
);

test("a finished v1 torrent with one padding file is never opened for writing nor read at every start", async () => {
  await using hybrid = await versionedPeer("hybrid", { "a.bin": 40_000, "b.bin": 5 });
  const padded = paddedV1(hybrid.torrentFile);
  await using app = await application();
  const media = join(app.directory, "media");
  const modes = async (mode: number) =>
    await Promise.all(hybrid.files.map(({ path }) => chmod(join(media, path), mode)));
  await Promise.all(hybrid.files.map(({ bytes, path }) => finished(join(media, path), bytes)));
  await modes(0o444);
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [{ ...padded, pieces: 4, savePath: media }]);
  let server = await app.start();
  const before = await contents(media);
  success(
    await server.client.imports.qbittorrent.post({
      closed: false,
      folder: profile,
      replacements: [],
      torrents: [padded.id],
    }),
  );
  expect(await checked(server.client)).toMatchObject({ failed: [], report: { imported: 1 } });
  const settled = async () =>
    await waitFor(
      () => torrent(server.client, padded),
      ({ error, status: current }) => current === "seeding" || error !== null,
    );
  const seeding = await settled();
  expect(seeding).toMatchObject({ error: null, status: "seeding" });
  expect(seeding.files).toHaveLength(3);
  expect(await contents(media)).toEqual(before);
  await server.stop();
  await modes(0o644);
  server = await app.start();
  expect(await settled()).toMatchObject({ error: null, status: "seeding" });
  await waitFor(
    () => Promise.resolve(verifiedRecords(app.directory, padded.id)),
    (records) => records.length === 2 && records.every(Boolean),
  );
  expect(await contents(media)).toEqual(before);
  await server.stop();

  await damageSilently(app.directory, padded.id, {
    path: join(media, "Shared", "a.bin"),
    position: 1,
  });
  const damaged = await contents(media);
  server = await app.start();
  expect(await settled()).toMatchObject({ error: null, status: "seeding" });
  expect(await contents(media)).toEqual(damaged);
}, 60_000);

test("an unfinished torrent leaves the incomplete folder of qBittorrent once it is finished", async () => {
  await using source = await peer(undefined, "Partial.mkv");
  await using receiver = webhookReceiver();
  await using app = await application();
  const incomplete = join(app.directory, "incomplete");
  const films = join(app.directory, "films");
  await mkdir(films);
  await finished(join(incomplete, "Partial.mkv"), source.bytes.subarray(0, pieceLength));
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [
    {
      fields: {
        completed_time: 0,
        pieces: Buffer.from([1, 0, 0, 0]),
        "qBt-category": "films",
        "qBt-downloadPath": "/incomplete",
        "qBt-savePath": "/films",
      },
      id: source.id,
      pieces: 4,
      savePath: "/incomplete",
      torrentFile: source.torrentFile,
    },
  ]);
  const { client } = await app.start();
  success(await client["completion-webhook"].put({ url: receiver.url }));
  const input = {
    folder: profile,
    replacements: [
      { from: "/incomplete", to: incomplete },
      { from: "/films", to: films },
    ],
  };
  const { categories, torrents } = success(await client.imports.qbittorrent.preview.post(input));
  const folder = films.replaceAll("\\", "/");
  expect(categories).toMatchObject([{ folder, name: "films" }]);
  expect(torrents).toMatchObject([
    { finalPath: folder, notes: [`Moves to ${folder} after it finishes.`], verdict: "checked" },
  ]);
  success(
    await client.imports.qbittorrent.post({ ...input, closed: false, torrents: [source.id] }),
  );
  await imported(client);
  expect(await checked(client)).toMatchObject({ failed: [], resumable: 1 });
  expect(success(await client.torrents({ id: source.id }).host.get())).toMatchObject({
    finalPath: films,
    savePath: incomplete,
  });

  success(await client.imports.qbittorrent.resume.post());
  success(await client.torrents({ id: source.id }).peers.post({ peer: source.address }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).host.get()),
    ({ finalPath, savePath }) => finalPath === null && savePath === films,
  );
  await waitFor(
    () => torrent(client, source),
    ({ status: current }) => current === "seeding",
  );
  expect(Buffer.from(await Bun.file(join(films, "Partial.mkv")).bytes())).toEqual(source.bytes);
  expect(await contents(incomplete)).toEqual([]);
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count === 1,
  );
}, 60_000);

test("an import waits until qBittorrent is closed", async () => {
  const source = await sources(["Complete.mkv"]);
  const complete = source("Complete.mkv");
  await using app = await application();
  const media = join(app.directory, "media");
  await finished(join(media, "Complete.mkv"), complete.bytes);
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [saved(complete)]);
  const { client } = await app.start();
  await using _open = await runningProgram(app.directory, "qbittorrent");
  const refused = await client.imports.qbittorrent.post({
    closed: true,
    folder: profile,
    replacements: [{ from: "/downloads", to: media }],
    torrents: [complete.id],
  });
  expect(refused.status).toBe(409);
  expect((await status(client)).report).toBeNull();
  expect(success(await client.state.get()).torrents).toEqual([]);
});

test("a container cannot see qBittorrent, so the user confirms that it is closed", async () => {
  const source = await sources(["Complete.mkv"]);
  const complete = source("Complete.mkv");
  await using app = await application({ entry: containerServer });
  const media = join(app.directory, "media");
  await finished(join(media, "Complete.mkv"), complete.bytes);
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [saved(complete)]);
  const tofu = container(app);
  const { client: visitor, url } = await tofu.start();
  const input = { folder: profile, replacements: [{ from: "/downloads", to: media }] };
  expect((await visitor.imports.qbittorrent.preview.post(input)).status).toBe(401);
  const { client } = await pairWith(url, await tofu.nextCode(1));
  expect(success(await client.imports.qbittorrent.preview.post(input)).running).toBeNull();
  const torrents = [complete.id];
  const start = { ...input, closed: true, torrents };
  expect((await visitor.imports.qbittorrent.post(start)).status).toBe(401);
  const refused = await client.imports.qbittorrent.post({ ...start, closed: false });
  expect(refused.status).toBe(409);
  success(await client.imports.qbittorrent.post(start));
  expect((await imported(client)).report?.imported).toBe(1);
});

test("a tracker address that the engine refuses does not stop its torrent", async () => {
  const source = await sources(["Complete.mkv", "Partial.mkv"]);
  const complete = source("Complete.mkv");
  const partial = source("Partial.mkv");
  await using app = await application();
  const media = join(app.directory, "media");
  await Promise.all([
    finished(join(media, "Complete.mkv"), complete.bytes),
    finished(join(media, "Partial.mkv"), partial.bytes.subarray(0, pieceLength)),
  ]);
  const profile = join(app.directory, "profile");
  const trackers = [["http://127.0.0.1:9/announce?key=1"]];
  await resumeFolder(profile, [
    saved(complete, { trackers }),
    saved(partial, { pieces: Buffer.from([1, 0, 0]), trackers }),
  ]);
  const { client } = await app.start();
  success(
    await client.imports.qbittorrent.post({
      closed: false,
      folder: profile,
      replacements: [{ from: "/downloads", to: media }],
      torrents: [complete.id, partial.id],
    }),
  );
  await imported(client);
  expect(await checked(client)).toMatchObject({ failed: [], resumable: 1 });
  await waitFor(
    async () => success(await client.torrents({ id: partial.id }).host.get()),
    ({ trackers: [tracker] }) => tracker?.message !== null,
  );
  success(await client.imports.qbittorrent.resume.post());
  await waitFor(
    () => torrent(client, partial),
    ({ error, status: current }) => error === null && current === "idle",
  );
  const host = await waitFor(
    async () => success(await client.torrents({ id: partial.id }).host.get()),
    ({ trackers: [tracker] }) => tracker?.status === "error",
  );
  expect(host.trackers).toMatchObject([
    { message: "InvalidTrackerUrl", status: "error", url: "http://127.0.0.1:9/announce?key=1" },
  ]);
  expect(await torrent(client, complete)).toMatchObject({ error: null, status: "seeding" });
});

test("a stopped import keeps what is done and continues later", async () => {
  const names = Array.from({ length: 30 }, (_, index) => `Episode ${index}.mkv`);
  const source = await sources(names, 1);
  const episodes = names.map(source);
  await using app = await application();
  const media = join(app.directory, "media");
  await Promise.all(episodes.map(({ bytes, name }) => finished(join(media, name), bytes)));
  const profile = join(app.directory, "profile");
  await resumeFolder(
    profile,
    episodes.map((episode) => saved(episode)),
  );
  const { client } = await app.start();
  const input = {
    closed: false,
    folder: profile,
    replacements: [{ from: "/downloads", to: media }],
    torrents: episodes.map(({ id }) => id),
  };
  success(await client.imports.qbittorrent.post(input));
  expect((await client.imports.qbittorrent.post(input)).status).toBe(409);
  success(await client.imports.qbittorrent.stop.post());
  const { report } = await imported(client);
  expect(report).toMatchObject({ notImported: [], stopped: true, total: 30 });
  expect(report?.done).toBeLessThan(30);
  const library = async () => success(await client.state.get()).torrents.length;
  expect(await library()).toBe(report?.imported ?? -1);

  success(await client.imports.qbittorrent.post(input));
  expect((await imported(client)).report).toMatchObject({ done: 30, stopped: false });
  expect(await library()).toBe(30);
}, 150_000);

test("a crash loses no check of an imported torrent, and its files stay until then", async () => {
  const source = await sources(["Complete.mkv", "Partial.mkv"]);
  const complete = source("Complete.mkv");
  const partial = source("Partial.mkv");
  await using app = await application({ entry: "tests/helpers/servers/held-check-server.ts" });
  const media = join(app.directory, "media");
  await Promise.all([
    finished(join(media, "Complete.mkv"), complete.bytes),
    finished(join(media, "Partial.mkv"), partial.bytes.subarray(0, pieceLength)),
  ]);
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [
    saved(complete),
    saved(partial, { pieces: Buffer.from([1, 0, 0]) }),
  ]);
  let server = await app.start();
  const held = join(app.directory, "state", "held-check");
  await Bun.write(held, "");
  const before = await contents(media);
  success(
    await server.client.imports.qbittorrent.post({
      closed: false,
      folder: profile,
      replacements: [{ from: "/downloads", to: media }],
      torrents: [complete.id, partial.id],
    }),
  );
  await imported(server.client);
  for (const { id } of [complete, partial]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each removal is refused on its own.
    const refused = await server.client.torrents({ id }).delete({ deleteFiles: true });
    expect(refused.status).toBe(409);
  }
  await server.kill();
  await rm(held);
  server = await app.start();
  const after = await waitFor(
    () => status(server.client),
    ({ resumable, waiting }) => waiting === 0 && resumable === 1,
  );
  expect(after).toMatchObject({ failed: [], report: null, resumable: 1 });
  expect(await userFiles(media, 1)).toEqual(before);
  success(await server.client.torrents({ id: complete.id }).delete({ deleteFiles: true }));
  expect(await Bun.file(join(media, "Complete.mkv")).exists()).toBe(false);
  expect(await Bun.file(join(media, "Partial.mkv")).exists()).toBe(true);
}, 60_000);

test("a rule that removes torrents at their limit waits for the check of an imported one", async () => {
  const source = await sources(["Default.mkv", "Stop.mkv"]);
  const inherits = source("Default.mkv");
  const stops = source("Stop.mkv");
  await using app = await application({ entry: "tests/helpers/servers/held-check-server.ts" });
  const media = join(app.directory, "media");
  await Promise.all([
    finished(join(media, "Default.mkv"), inherits.bytes),
    finished(join(media, "Stop.mkv"), stops.bytes),
  ]);
  const profile = join(app.directory, "qBittorrent");
  await resumeFolder(profile, [saved(inherits), saved(stops, { "qBt-shareLimitAction": "Stop" })]);
  const held = join(app.directory, "state", "held-check");
  const { client } = await app.start();
  await Promise.all([
    Bun.write(held, ""),
    Bun.write(join(app.directory, "state", "moving-check"), ""),
  ]);
  const seeding = { action: "remove" as const, inactiveMinutes: -1, minutes: 30, ratio: -1 };
  success(await client.settings.patch({ seeding }));
  const input = { folder: profile, replacements: [{ from: "/downloads", to: media }] };
  const preview = success(await client.imports.qbittorrent.preview.post(input));
  const torrents = preview.torrents.map(({ sourceId }) => sourceId);
  success(await client.imports.qbittorrent.post({ ...input, closed: false, torrents }));
  expect((await imported(client)).report?.imported).toBe(2);
  await waitFor(
    () => torrent(client, inherits),
    ({ seedLimitReached }) => seedLimitReached === "time",
  );
  await Bun.sleep(7000);
  const listed = async () => success(await client.state.get()).torrents.map(({ id }) => id);
  expect(new Set(await listed())).toEqual(new Set([inherits.id, stops.id]));

  await rm(held);
  await waitFor(listed, (ids) => !ids.includes(inherits.id), 20_000);
  expect(await torrent(client, stops)).toMatchObject({
    seedLimitReached: "time",
    seeding: { action: "pause", inactiveMinutes: null, minutes: null, ratio: null },
  });
  expect(await Bun.file(join(media, "Default.mkv")).exists()).toBe(true);
}, 60_000);
