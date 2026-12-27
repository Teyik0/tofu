import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

const MISSING = "0".repeat(40);
const read = async (path: string) => Buffer.from(await Bun.file(path).bytes());

test("bulk actions report each torrent, name every partial failure and keep data intact", async () => {
  await using first = await peer(undefined, "First.mkv");
  await using second = await peer(undefined, "Second.mkv");
  await using third = await peer(undefined, "Third.mkv");
  await using app = await application();
  const { client, url } = await app.start();
  const sources = [first, second, third];
  await Promise.all(
    sources.map(async (source) => {
      success(await client.torrents.post({ paused: false, source: source.magnet }));
      await waitFor(
        async () => success(await client.torrents({ id: source.id }).get()),
        (torrent) => torrent.status === "seeding",
      );
    }),
  );
  const ids = [first.id, second.id];

  const paused = await client.bulk.post({ action: "pause", ids: [first.id, MISSING, second.id] });
  expect(paused.status).toBe(207);
  expect(paused.data?.results).toEqual([
    { id: first.id, outcome: "done" },
    { detail: expect.any(String), id: MISSING, outcome: "failed", status: 404 },
    { id: second.id, outcome: "done" },
  ]);
  const library = success(await client.state.get()).torrents;
  expect(Object.fromEntries(library.map(({ id, status }) => [id, status]))).toEqual({
    [first.id]: "paused",
    [second.id]: "paused",
    [third.id]: "seeding",
  });

  success(await client.bulk.post({ action: "tags", add: ["keep", "drop"], ids, remove: [] }));
  success(await client.bulk.post({ action: "tags", add: ["new"], ids, remove: ["drop"] }));
  await Promise.all(
    ids.map(async (id) =>
      expect(success(await client.torrents({ id }).get()).tags).toEqual(["keep", "new"]),
    ),
  );
  expect(success(await client.torrents({ id: third.id }).get()).tags).toEqual([]);

  const folder = join(app.directory, "anime");
  const category = success(await client.destinations.post({ downloadPath: folder, name: "Anime" }));
  const organization = { autoManaged: true, categoryId: null, tags: ["keep", "new"] };
  success(await client.torrents({ id: first.id }).organization.put(organization));
  success(await client.bulk.post({ action: "category", categoryId: category.id, ids }));
  expect(success(await client.torrents({ id: first.id }).get())).toMatchObject({
    categoryId: category.id,
    destinationId: category.id,
    status: "paused",
    tags: ["keep", "new"],
  });
  expect(success(await client.torrents({ id: second.id }).get())).toMatchObject({
    autoManaged: false,
    categoryId: category.id,
    destinationId: "default",
  });
  expect(await read(join(folder, first.filename))).toEqual(first.bytes);
  expect(await Bun.file(join(app.downloadPath, first.filename)).exists()).toBe(false);
  expect(await read(join(app.downloadPath, second.filename))).toEqual(second.bytes);

  await Bun.write(join(app.downloadPath, second.filename), new Uint8Array(second.bytes.length));
  expect(success(await client.bulk.post({ action: "verify", ids })).results).toEqual(
    ids.map((id) => ({ id, outcome: "started" })),
  );
  await waitFor(
    async () => success(await client.torrents({ id: second.id }).get()),
    (torrent) => torrent.progress === 0,
  );
  expect(success(await client.torrents({ id: first.id }).get()).progress).toBe(1);

  await Promise.all(
    [
      { action: "remove", ids },
      { action: "remove", deleteFiles: true },
      { action: "remove", deleteFiles: true, ids: [] },
      { action: "category", ids },
      { action: "category", categoryId: category.id },
      { action: "verify" },
    ].map(async (body) => {
      const refused = await fetch(`${url}/api/bulk`, {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", origin: url },
        method: "POST",
      });
      expect(refused.status).toBe(422);
    }),
  );
  expect(success(await client.state.get()).torrents).toHaveLength(3);

  success(await client.bulk.post({ action: "remove", deleteFiles: false, ids: [first.id] }));
  expect(await read(join(folder, first.filename))).toEqual(first.bytes);
  await Bun.write(join(app.downloadPath, "notes.txt"), "Keep this file");
  const removed = await client.bulk.post({
    action: "remove",
    deleteFiles: true,
    ids: [second.id, MISSING, third.id],
  });
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  expect(removed.data?.results).toContainEqual({ id: second.id, outcome: "done" });
  expect(removed.data?.results).toContainEqual({ id: third.id, outcome: "done" });
  const remaining = await readdir(app.downloadPath);
  expect(remaining).toContain("notes.txt");
  const leftovers = remaining.filter((name) => name !== "notes.txt");
  const owners = await Promise.all(
    leftovers.map(async (name) =>
      (await read(join(app.downloadPath, name))).subarray(4, 24).toString("hex"),
    ),
  );
  expect(owners.filter((id) => id !== first.id)).toEqual([]);
}, 60_000);

test("bulk actions follow the role and file deletion grant of a paired device", async () => {
  await using source = await peer();
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const outside = success(
    await client.destinations.post({
      downloadPath: join(app.directory, "outside"),
      name: "Outside",
    }),
  );
  const organization = { autoManaged: true, categoryId: null, tags: [] };
  success(await client.torrents({ id: source.id }).organization.put(organization));
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Phone",
      role: "playback",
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
      label: "Phone",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  const pairing = success(paired);
  if (!("device" in pairing)) {
    throw new Error("The invitation was not redeemed");
  }
  const phone = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  const ids = [source.id];
  expect((await phone.bulk.post({ action: "pause", ids })).status).toBe(403);
  expect((await phone.bulk.post({ action: "remove", deleteFiles: false, ids })).status).toBe(403);

  success(await owner.access.devices({ id: pairing.device.id }).patch({ role: "management" }));
  success(await phone.bulk.post({ action: "pause", ids }));
  const path = join(app.downloadPath, source.filename);
  expect((await phone.bulk.post({ action: "remove", deleteFiles: true, ids })).status).toBe(403);
  expect(await read(path)).toEqual(source.bytes);
  const moved = await phone.bulk.post({ action: "category", categoryId: outside.id, ids });
  expect(moved.status).toBe(207);
  expect(moved.data?.results).toMatchObject([{ id: source.id, outcome: "failed", status: 403 }]);
  expect(await read(path)).toEqual(source.bytes);
  success(await phone.bulk.post({ action: "remove", deleteFiles: false, ids }));
  expect(success(await owner.state.get()).torrents).toHaveLength(0);
  expect(await read(path)).toEqual(source.bytes);
}, 60_000);
