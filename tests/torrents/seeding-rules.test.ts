import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { link, realpath } from "node:fs/promises";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import type { SeedingRule } from "../../src/api/modules/torrents/helpers/settings-model";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { reuseTorrent } from "../helpers/reuse-torrent";
import { seededSeason } from "../helpers/season";
import { connect, downloader } from "../helpers/transmission-rpc";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

const unset: SeedingRule = { action: null, inactiveMinutes: null, minutes: null, ratio: null };
const never = { action: "pause" as const, inactiveMinutes: -1, minutes: -1, ratio: -1 };

async function seed(client: Client, folder: string, name: string, trackers: string[] = []) {
  const path = join(folder, name);
  await Bun.write(path, randomBytes(65_536));
  const created = success(
    await client["torrent-creation"].post({
      comment: "",
      path,
      pieceSize: "16384",
      private: false,
      startSeeding: true,
      trackers,
    }),
  );
  const { infoHash: id } = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
  await waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  return { id, path };
}

async function listed(client: Client) {
  return success(await client.state.get()).torrents.map(({ id }) => id);
}

function removed(client: Client, id: string) {
  return waitFor(
    () => listed(client),
    (ids) => !ids.includes(id),
  );
}

test("each limit comes from the torrent, then its tracker, then its category, then the settings", async () => {
  await using app = await application();
  let server = await app.start();
  const { id } = await seed(server.client, app.downloadPath, "Show.bin", [
    "http://unknown.localhost:9/announce",
    "http://EU.Private.Tracker.localhost:9/announce",
    "http://other.localhost:9/announce",
  ]);
  const goal = async () => success(await server.client.torrents({ id }).host.get()).seedingGoal;
  success(
    await server.client.settings.patch({
      seeding: { action: "pause", inactiveMinutes: 500, minutes: 500, ratio: 10 },
      trackerSeeding: [
        { host: "tracker.localhost", limits: { ...unset, ratio: 90 } },
        { host: "private.tracker.localhost", limits: { ...unset, minutes: -1, ratio: 20 } },
        { host: "other.localhost", limits: { ...unset, ratio: 70 } },
      ],
    }),
  );
  const category = success(
    await server.client.destinations.post({
      downloadPath: join(app.directory, "anime"),
      name: "Anime",
      seeding: { action: "remove", inactiveMinutes: 300, minutes: 600, ratio: 30 },
    }),
  );
  const torrent = server.client.torrents({ id });
  success(
    await torrent.organization.put({ autoManaged: false, categoryId: category.id, tags: [] }),
  );
  success(await torrent.options.patch({ seeding: { ...unset, inactiveMinutes: 900 } }));
  const resolved = {
    action: { from: "category", name: "Anime", value: "remove" },
    inactiveMinutes: { from: "torrent", name: null, value: 900 },
    minutes: { from: "tracker", name: "private.tracker.localhost", value: -1 },
    ratio: { from: "tracker", name: "private.tracker.localhost", value: 20 },
  } as const;
  expect(await goal()).toEqual(resolved);

  await server.stop();
  {
    using db = new Database(join(app.directory, "state/tofu.sqlite"));
    db.run("UPDATE torrents SET value = json_remove(value, '$.detail.seeding.action')");
  }
  server = await app.start();
  expect(await goal()).toEqual(resolved);

  success(
    await server.client
      .torrents({ id })
      .trackers.put({ urls: ["http://nottracker.localhost:9/announce"] }),
  );
  expect((await goal()).ratio).toEqual({ from: "category", name: "Anime", value: 30 });
  success(await server.client.torrents({ id }).options.patch({ seeding: unset }));
  success(await server.client.destinations({ id: category.id }).delete());
  expect(await goal()).toEqual({
    action: { from: "server", name: null, value: "pause" },
    inactiveMinutes: { from: "server", name: null, value: 500 },
    minutes: { from: "server", name: null, value: 500 },
    ratio: { from: "server", name: null, value: 10 },
  });
});

test("a tracker rule takes only its torrents off the list, keeps their files and says where they are", async () => {
  await using app = await application();
  const { client } = await app.start();
  const kept = await seed(client, app.downloadPath, "Kept.bin");
  const forced = await seed(client, app.downloadPath, "Forced.bin", [
    "http://forced.tracker.localhost:9/announce",
  ]);
  const leaving = await seed(client, app.downloadPath, "Leaving.bin", [
    "http://announce.tracker.localhost:9/announce",
  ]);
  success(await client.torrents({ id: forced.id }).options.patch({ forceStart: true }));
  const trackerSeeding = [
    {
      host: "tracker.localhost",
      limits: { ...unset, action: "remove" as const, minutes: 0 },
    },
  ];
  expect(
    success(await client.seeding.preview.post({ change: "settings", trackerSeeding })),
  ).toEqual({ listedElsewhere: 0, pause: 0, remove: 1 });
  expect(await listed(client)).toHaveLength(3);
  success(await client.settings.patch({ trackerSeeding }));
  await removed(client, leaving.id);
  expect((await listed(client)).toSorted()).toEqual([forced.id, kept.id].toSorted());
  expect(await Bun.file(leaving.path).exists()).toBe(true);
  expect(success(await client.seeding.removals.get())).toEqual([
    {
      folder: await realpath(app.downloadPath),
      id: leaving.id,
      name: "Leaving.bin",
      reason: "time",
      removedAt: expect.any(Number),
      rule: { from: "tracker", name: "tracker.localhost" },
    },
  ]);
});

test("moving a torrent to a category, changing the category or deleting it counts what its limits stop", async () => {
  await using app = await application();
  let server = await app.start();
  const { id } = await seed(server.client, app.downloadPath, "Show.bin");
  const rule = { ...unset, action: "remove" as const, minutes: 0 };
  const category = success(
    await server.client.destinations.post({
      downloadPath: join(app.directory, "anime"),
      name: "Anime",
      seeding: rule,
    }),
  );
  const preview = async (change: Parameters<typeof server.client.seeding.preview.post>[0]) =>
    success(await server.client.seeding.preview.post(change));
  const nothing = { listedElsewhere: 0, pause: 0, remove: 0 };
  expect(await preview({ categoryId: category.id, change: "move", ids: [id] })).toEqual({
    listedElsewhere: 0,
    pause: 0,
    remove: 1,
  });
  expect(await preview({ change: "category", id: category.id, seeding: rule })).toEqual(nothing);

  const own = { ...unset, action: "pause" as const };
  success(await server.client.torrents({ id }).options.patch({ seeding: own }));
  success(
    await server.client
      .torrents({ id })
      .organization.put({ autoManaged: false, categoryId: category.id, tags: [] }),
  );
  const { seedLimitReached } = await waitFor(
    async () => success(await server.client.torrents({ id }).get()),
    (torrent) => torrent.status === "paused",
  );
  expect(seedLimitReached).toBe("time");
  const paused = success(await server.client.torrents({ id }).host.get());
  expect(paused.seedingGoal).toMatchObject({
    action: { from: "torrent", value: "pause" },
    minutes: { from: "category", name: "Anime", value: 0 },
  });
  await server.stop();
  server = await app.start();
  const restored = success(await server.client.torrents({ id }).host.get());
  expect(restored.seedingGoal).toEqual(paused.seedingGoal);
  success(await server.client.settings.patch({ seeding: { ...never, minutes: 0 } }));
  success(await server.client.torrents({ id }).options.patch({ forceStart: true }));
  await waitFor(
    async () => success(await server.client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expect(await preview({ change: "delete-category", id: category.id })).toEqual(nothing);
  success(
    await server.client.destinations({ id: category.id }).put({
      downloadPath: join(app.directory, "anime"),
      name: "Anime",
      seeding: never,
    }),
  );
  success(await server.client.torrents({ id }).options.patch({ forceStart: false }));
  expect(await preview({ change: "delete-category", id: category.id })).toEqual({
    listedElsewhere: 0,
    pause: 1,
    remove: 0,
  });
  expect(await preview({ change: "category", id: category.id, seeding: rule })).toEqual({
    listedElsewhere: 1,
    pause: 1,
    remove: 0,
  });
});

test("a torrent whose files another one uses, or that Sonarr added, stays in the list at its limit", async () => {
  await using release = await peer(undefined, "Release.mkv");
  await using app = await application();
  const { client, url } = await app.start();
  const { authorization } = await connect(client, "sonarr");
  const rpc = downloader(url, authorization);
  await rpc.call("torrent-add", {
    "download-dir": join(app.downloadPath, "tv"),
    metainfo: Buffer.from(release.torrentFile).toString("base64"),
    paused: false,
  });
  const address = new URL(release.magnet).searchParams.get("x.pe") ?? "";
  success(await client.torrents({ id: release.id }).peers.post({ peer: address }));
  await waitFor(
    async () => success(await client.torrents({ id: release.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const shared = await seed(client, app.downloadPath, "Shared.bin");
  const twin = await reuseTorrent(app.directory, [
    { bytes: new Uint8Array(await Bun.file(shared.path).bytes()), path: "Twin.bin" },
  ]);
  const { files } = success(
    await client.torrents.reuse.preview.post({ sourceId: shared.id, torrent: twin.torrent }),
  );
  success(
    await client.torrents.reuse.post({
      destinationId: "default",
      files: files.map((file) => ({ index: file.index, sourcePath: file.suggested })),
      operationId: crypto.randomUUID(),
      paused: false,
      sourceId: shared.id,
      torrent: twin.torrent,
    }),
  );
  await waitFor(
    async () => success(await client.torrents({ id: twin.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const leaving = await seed(client, app.downloadPath, "Leaving.bin");
  const seeding = { ...never, action: "remove" as const, minutes: 0 };
  expect(success(await client.seeding.preview.post({ change: "settings", seeding }))).toEqual({
    listedElsewhere: 0,
    pause: 1,
    remove: 1,
  });
  success(await client.settings.patch({ seeding }));
  await removed(client, leaving.id);
  expect((await listed(client)).toSorted()).toEqual([release.id, shared.id, twin.id].toSorted());
  expect(success(await client.torrents({ id: release.id }).get())).toMatchObject({
    seedLimitReached: "time",
    status: "paused",
  });
  const { seedingGoal: goal } = success(await client.torrents({ id: release.id }).host.get());
  expect(goal.action).toEqual({ from: "torrent", name: null, value: "pause" });
  expect(await rpc.torrents()).toHaveLength(1);
});

test("a torrent paused at its limit stays in the list while a file ticked since is not downloaded", async () => {
  await using source = await application();
  const second = randomBytes(65_536);
  const season = await seededSeason(source, {
    "Episode 1.mkv": randomBytes(65_536),
    "Episode 2.mkv": second,
  });
  await using app = await application();
  const { client } = await app.start();
  const torrent = client.torrents({ id: season.id });
  const reach = (wanted: string) =>
    waitFor(
      async () => success(await torrent.get()),
      ({ status }) => status === wanted,
    );
  success(await client.torrents.file.post({ file: season.file, paused: "true" }));
  success(await torrent.files({ index: "1" }).put({ priority: "skip" }));
  success(await torrent.resume.post());
  await season.connect(client);
  await reach("seeding");
  const seeding = { ...never, minutes: 0 };
  success(await client.settings.patch({ seeding }));
  expect(await reach("paused")).toMatchObject({ seedLimitReached: "time" });

  success(await torrent.files({ index: "1" }).put({ priority: "normal" }));
  const removing = { ...seeding, action: "remove" as const };
  expect(
    success(await client.seeding.preview.post({ change: "settings", seeding: removing })),
  ).toEqual({ listedElsewhere: 0, pause: 0, remove: 0 });
  success(await client.settings.patch({ seeding: removing }));
  await Bun.sleep(7000);
  expect(await listed(client)).toEqual([season.id]);

  const queue = { enabled: true, maxActive: 0, maxDownloads: 0, maxSeeds: 0 };
  success(await client.settings.patch({ queue, seeding }));
  success(await torrent.resume.post());
  expect(await reach("queued")).toMatchObject({ waitingToSeed: false });
  success(await client.settings.patch({ queue: { ...queue, enabled: false } }));
  await season.connect(client);
  await waitFor(
    async () => success(await torrent.get()),
    ({ files }) => files[1]?.progress === 1,
  );
  expect(await reach("paused")).toMatchObject({ seedLimitReached: "time" });
  const downloaded = await Bun.file(join(app.downloadPath, "Season", "Episode 2.mkv")).bytes();
  expect(second.equals(downloaded)).toBe(true);
  success(await client.settings.patch({ seeding: removing }));
  await removed(client, season.id);
}, 90_000);

for (const restarted of [false, true]) {
  test(`a torrent whose files a media library links leaves the list at its limit${restarted ? " after a restart" : ""}`, async () => {
    await using app = await application();
    let server = await app.start();
    const { id, path } = await seed(server.client, app.downloadPath, "Episode.mkv");
    const bytes = Buffer.from(await Bun.file(path).bytes());
    const imported = join(app.directory, "Imported.mkv");
    await link(path, imported);
    if (restarted) {
      await server.stop();
      server = await app.start();
      const { sharedData } = await waitFor(
        async () => success(await server.client.torrents({ id }).get()),
        (torrent) => torrent.status === "seeding",
      );
      expect(sharedData).toBe(true);
    }
    const seeding = { ...never, action: "remove" as const, minutes: 0 };
    expect(
      success(await server.client.seeding.preview.post({ change: "settings", seeding })),
    ).toEqual({ listedElsewhere: 0, pause: 0, remove: 1 });
    success(await server.client.settings.patch({ seeding }));
    await removed(server.client, id);
    expect(success(await server.client.seeding.removals.get()).map((item) => item.id)).toEqual([
      id,
    ]);
    expect(bytes.equals(await Bun.file(path).bytes())).toBe(true);
    expect(bytes.equals(await Bun.file(imported).bytes())).toBe(true);
  });
}
