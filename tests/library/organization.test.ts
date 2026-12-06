import { expect, test } from "bun:test";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

test("categories and multiple tags persist, automatic folders preserve pause, queue and forced states", async () => {
  await using first = await peer(undefined, "Automatic.mkv");
  await using second = await peer(undefined, "Manual.mkv");
  await using app = await application();
  let server = await app.start();
  const originalFolder = join(app.directory, "anime");
  const category = success(
    await server.client.destinations.post({ downloadPath: originalFolder, name: "Anime" }),
  );
  success(await server.client.torrents.post({ paused: false, source: first.magnet }));
  success(
    await server.client.torrents.post({
      destinationId: category.id,
      paused: false,
      source: second.magnet,
    }),
  );
  await Promise.all(
    [first, second].map(async (source) => {
      await waitFor(
        async () => success(await server.client.torrents({ id: source.id }).get()),
        (torrent) => torrent.status === "seeding",
      );
      success(await server.client.torrents({ id: source.id }).pause.post());
    }),
  );
  success(
    await server.client.torrents({ id: first.id }).organization.put({
      autoManaged: false,
      categoryId: category.id,
      tags: ["favorites", "watch later"],
    }),
  );
  const manual = success(await server.client.torrents({ id: first.id }).get());
  expect(manual).toMatchObject({
    autoManaged: false,
    categoryId: category.id,
    destinationId: "default",
    status: "paused",
    tags: ["favorites", "watch later"],
  });
  expect(success(await server.client.torrents({ id: first.id }).host.get()).savePath).toBe(
    app.downloadPath,
  );
  await server.stop();
  server = await app.start();
  expect(success(await server.client.torrents({ id: first.id }).get()).tags).toEqual([
    "favorites",
    "watch later",
  ]);
  success(
    await server.client.torrents({ id: first.id }).organization.put({
      autoManaged: true,
      categoryId: category.id,
      tags: ["favorites", "watch later"],
    }),
  );
  expect(success(await server.client.torrents({ id: first.id }).get())).toMatchObject({
    autoManaged: true,
    categoryId: category.id,
    destinationId: category.id,
    status: "paused",
  });
  expect(new Uint8Array(await Bun.file(join(originalFolder, first.filename)).bytes())).toEqual(
    new Uint8Array(first.bytes),
  );
  expect(await Bun.file(join(app.downloadPath, first.filename)).exists()).toBe(false);

  success(
    await server.client.settings.patch({
      queue: { enabled: true, maxActive: 0, maxDownloads: 0, maxSeeds: 0 },
    }),
  );
  success(await server.client.torrents({ id: first.id }).resume.post());
  const queued = success(await server.client.torrents({ id: first.id }).get());
  expect(queued.status).toBe("queued");
  const nextFolder = join(app.directory, "anime-next");
  success(
    await server.client
      .destinations({ id: category.id })
      .put({ downloadPath: nextFolder, moveFiles: false, name: "Anime" }),
  );
  const moved = success(await server.client.torrents({ id: first.id }).get());
  expect(moved).toMatchObject({
    forceStart: false,
    queuePosition: queued.queuePosition,
    status: "queued",
    tags: ["favorites", "watch later"],
  });
  expect(success(await server.client.torrents({ id: first.id }).host.get()).savePath).toBe(
    nextFolder,
  );
  expect(success(await server.client.torrents({ id: second.id }).host.get()).savePath).toBe(
    originalFolder,
  );
  expect(new Uint8Array(await Bun.file(join(originalFolder, second.filename)).bytes())).toEqual(
    new Uint8Array(second.bytes),
  );
  expect(await Bun.file(join(originalFolder, first.filename)).exists()).toBe(false);
  success(await server.client.torrents({ id: first.id }).options.patch({ forceStart: true }));
  await waitFor(
    async () => success(await server.client.torrents({ id: first.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const finalFolder = join(app.directory, "anime-final");
  success(
    await server.client
      .destinations({ id: category.id })
      .put({ downloadPath: finalFolder, moveFiles: false, name: "Anime" }),
  );
  const forced = success(await server.client.torrents({ id: first.id }).get());
  expect(forced.forceStart).toBe(true);
  expect(forced.queuePosition).toBe(queued.queuePosition);
  expect(new Uint8Array(await Bun.file(join(finalFolder, first.filename)).bytes())).toEqual(
    new Uint8Array(first.bytes),
  );
  success(await server.client.destinations({ id: category.id }).delete());
  expect(success(await server.client.torrents({ id: first.id }).get())).toMatchObject({
    autoManaged: false,
    categoryId: null,
    destinationId: "default",
    forceStart: true,
  });
  expect(success(await server.client.torrents({ id: first.id }).host.get()).savePath).toBe(
    finalFolder,
  );
  await server.stop();
  server = await app.start();
  expect(success(await server.client.torrents({ id: first.id }).get())).toMatchObject({
    autoManaged: false,
    categoryId: null,
    tags: ["favorites", "watch later"],
  });
  const survivingFolder = join(app.directory, "surviving-category");
  const survivor = success(
    await server.client.destinations.post({ downloadPath: survivingFolder, name: "Survivor" }),
  );
  success(
    await server.client
      .torrents({ id: second.id })
      .organization.put({ autoManaged: true, categoryId: survivor.id, tags: ["archive"] }),
  );
  success(
    await server.client
      .torrents({ id: first.id })
      .organization.put({ autoManaged: true, categoryId: null, tags: ["favorites"] }),
  );
  success(await server.client.destinations({ id: "default" }).delete());
  expect(success(await server.client.torrents({ id: first.id }).get())).toMatchObject({
    autoManaged: false,
    categoryId: null,
  });
  expect(success(await server.client.torrents({ id: first.id }).host.get()).savePath).toBe(
    app.downloadPath,
  );
  expect(success(await server.client.torrents({ id: second.id }).get())).toMatchObject({
    autoManaged: true,
    categoryId: "default",
    destinationId: "default",
  });
  expect(success(await server.client.torrents({ id: second.id }).host.get()).savePath).toBe(
    survivingFolder,
  );
  // Two downloads and two application lifecycles: a stalled restart must report within the budget.
}, 60_000);

test("automatic category moves refuse collisions without changing files or organization", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await client.torrents({ id: source.id }).pause.post());
  const folder = join(app.directory, "occupied");
  await mkdir(folder);
  await Bun.write(join(folder, source.filename), "existing data");
  const category = success(
    await client.destinations.post({ downloadPath: folder, name: "Occupied" }),
  );
  expect(
    (
      await client
        .torrents({ id: source.id })
        .organization.put({ autoManaged: true, categoryId: category.id, tags: ["changed"] })
    ).status,
  ).toBe(409);
  expect(success(await client.torrents({ id: source.id }).get())).toMatchObject({
    autoManaged: false,
    categoryId: null,
    destinationId: "default",
    status: "paused",
    tags: [],
  });
  expect(await Bun.file(join(folder, source.filename)).text()).toBe("existing data");
  expect(new Uint8Array(await Bun.file(join(app.downloadPath, source.filename)).bytes())).toEqual(
    new Uint8Array(source.bytes),
  );
  expect(
    (
      await client
        .torrents({ id: source.id })
        .organization.put({ autoManaged: false, categoryId: "unknown", tags: [] })
    ).status,
  ).toBe(404);
  expect(
    (
      await client
        .torrents({ id: source.id })
        .organization.put({ autoManaged: false, categoryId: null, tags: ["same", "same"] })
    ).status,
  ).toBe(422);
});

test("remote administrators can organize torrents only inside configured storage roots", async () => {
  await using source = await peer();
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await client.torrents({ id: source.id }).pause.post());
  const outside = success(
    await client.destinations.post({
      downloadPath: join(app.directory, "outside-root"),
      name: "Outside",
    }),
  );
  const inside = success(
    await client.destinations.post({
      downloadPath: join(app.downloadPath, "inside"),
      name: "Inside",
    }),
  );
  success(await client["storage-roots"].get());
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Admin",
      role: "administration",
    }),
  );
  const sharing = await client.connections.put({
    enabled: true,
    proxyOrigin: "https://tofu.example.test",
    transport: "proxy",
  });
  success(sharing);
  const owner = treaty<Api>(url, {
    headers: { cookie: sessionCookie(sharing.response), origin: url },
  }).api;
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Admin",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  success(paired);
  const remote = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  expect(
    (
      await remote
        .torrents({ id: source.id })
        .organization.put({ autoManaged: true, categoryId: outside.id, tags: [] })
    ).status,
  ).toBe(403);
  success(
    await remote
      .torrents({ id: source.id })
      .organization.put({ autoManaged: false, categoryId: outside.id, tags: ["remote"] }),
  );
  expect(success(await owner.torrents({ id: source.id }).host.get()).savePath).toBe(
    app.downloadPath,
  );
  success(
    await remote
      .torrents({ id: source.id })
      .organization.put({ autoManaged: true, categoryId: inside.id, tags: ["remote"] }),
  );
  expect(success(await owner.torrents({ id: source.id }).host.get()).savePath).toBe(
    join(app.downloadPath, "inside"),
  );
});

test.skipIf(process.platform === "win32")(
  "storage locations in unreadable folders are refused with a 400",
  async () => {
    await using app = await application();
    const { client } = await app.start();
    const locked = join(app.directory, "locked");
    const root = success(
      await client["storage-roots"].post({ name: "Locked", path: join(locked, "library") }),
    );
    await chmod(locked, 0o000);
    await using restore = new AsyncDisposableStack();
    restore.defer(() => chmod(locked, 0o755));

    const added = await client["storage-roots"].post({
      name: "Unusable",
      path: join(locked, "other"),
    });
    expect(added.status).toBe(400);
    expect(added.error?.value).toMatchObject({
      detail: expect.stringContaining("This folder cannot be used"),
    });

    const resolved = await client.destinations["within-root"].post({
      folder: "anime",
      name: "Anime",
      rootId: root.id,
    });
    expect(resolved.status).toBe(400);
    expect(resolved.error?.value).toMatchObject({
      detail: expect.stringContaining("This folder cannot be used"),
    });
  },
);
