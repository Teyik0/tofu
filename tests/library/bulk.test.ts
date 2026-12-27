import { expect, test } from "bun:test";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import type { LibraryTorrentDetail } from "../../src/api/modules/torrents/helpers/projection";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { reuseTorrent } from "../helpers/reuse-torrent";

const MISSING = "0".repeat(40);
const read = async (path: string) => Buffer.from(await Bun.file(path).bytes());

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

function waitForTorrent(
  client: Client,
  id: string,
  ready: (torrent: LibraryTorrentDetail) => boolean,
) {
  return waitFor(async () => success(await client.torrents({ id }).get()), ready);
}

async function seed(client: Client, sources: { id: string; magnet: string }[]) {
  for (const source of sources) {
    // biome-ignore lint/performance/noAwaitInLoops: The order of additions is the queue order.
    success(await client.torrents.post({ paused: false, source: source.magnet }));
  }
  await Promise.all(
    sources.map(({ id }) => waitForTorrent(client, id, (torrent) => torrent.status === "seeding")),
  );
}

async function selected(client: Client, ids: string[]) {
  const { torrents } = success(await client.state.get({ query: { detail: "false" } }));
  return ids.map((id) => ({
    addedAt: torrents.find((torrent) => torrent.id === id)?.addedAt ?? 0,
    id,
  }));
}

async function pairPhone(
  { client, url }: { client: Client; url: string },
  grants: { canDeleteFiles: boolean; role: "management" | "playback" },
) {
  const invitation = success(
    await client.access.invitations.post({ ...grants, expiresInMinutes: 10, label: "Phone" }),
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
  return { device: owner.access.devices({ id: pairing.device.id }), owner, phone };
}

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
  const folders = success(await client.state.get()).torrents;
  expect(folders.find((torrent) => torrent.id === first.id)?.folderIds).toEqual([category.id]);
  expect(folders.find((torrent) => torrent.id === second.id)?.folderIds).toEqual(["default"]);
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
      { action: "remove", torrents: [{ addedAt: 1, id: first.id }] },
      { action: "remove", deleteFiles: true },
      { action: "remove", deleteFiles: true, ids },
      { action: "remove", deleteFiles: true, torrents: [] },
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

  const kept = await selected(client, [first.id]);
  const replaced = await client.bulk.post({
    action: "remove",
    deleteFiles: true,
    torrents: [{ addedAt: 1, id: first.id }],
  });
  expect(replaced.status).toBe(207);
  expect(replaced.data?.results).toMatchObject([{ id: first.id, outcome: "failed", status: 409 }]);
  success(await client.bulk.post({ action: "remove", deleteFiles: false, torrents: kept }));
  expect(await read(join(folder, first.filename))).toEqual(first.bytes);
  await Bun.write(join(app.downloadPath, "notes.txt"), "Keep this file");
  const removed = await client.bulk.post({
    action: "remove",
    deleteFiles: true,
    torrents: await selected(client, [second.id, MISSING, third.id]),
  });
  expect(removed.status).toBe(207);
  expect(removed.data?.results).toEqual([
    { id: second.id, outcome: "done" },
    { detail: expect.any(String), id: MISSING, outcome: "failed", status: 404 },
    { id: third.id, outcome: "done" },
  ]);
  expect(success(await client.state.get()).torrents).toHaveLength(0);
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
  const { device, owner, phone } = await pairPhone(
    { client, url },
    { canDeleteFiles: false, role: "playback" },
  );
  const ids = [source.id];
  const torrents = await selected(owner, ids);
  expect((await phone.bulk.post({ action: "pause", ids })).status).toBe(403);
  expect((await phone.bulk.post({ action: "remove", deleteFiles: false, torrents })).status).toBe(
    403,
  );

  success(await device.patch({ role: "management" }));
  success(await phone.bulk.post({ action: "pause", ids }));
  const path = join(app.downloadPath, source.filename);
  expect((await phone.bulk.post({ action: "remove", deleteFiles: true, torrents })).status).toBe(
    403,
  );
  expect(await read(path)).toEqual(source.bytes);
  const moved = await phone.bulk.post({ action: "category", categoryId: outside.id, ids });
  expect(moved.status).toBe(207);
  expect(moved.data?.results).toMatchObject([{ id: source.id, outcome: "failed", status: 403 }]);
  expect(await read(path)).toEqual(source.bytes);
  success(await phone.bulk.post({ action: "remove", deleteFiles: false, torrents }));
  expect(success(await owner.state.get()).torrents).toHaveLength(0);
  expect(await read(path)).toEqual(source.bytes);
}, 60_000);

test("a torrent the engine refuses to stop never fails the others changed with it", async () => {
  await using first = await peer(undefined, "First.mkv");
  await using second = await peer(undefined, "Second.mkv");
  await using third = await peer(undefined, "Third.mkv");
  await using app = await application({ entry: "tests/helpers/servers/engine-removals-server.ts" });
  const { client } = await app.start();
  await seed(client, [first, second, third]);
  const failing = join(app.directory, "state", "failed-removal");
  const ids = [first.id, second.id, third.id];

  await Bun.write(failing, second.id);
  const paused = await client.bulk.post({ action: "pause", ids });
  expect(paused.status).toBe(207);
  expect(paused.data?.results).toEqual([
    { id: first.id, outcome: "done" },
    { detail: expect.any(String), id: second.id, outcome: "failed", status: 500 },
    { id: third.id, outcome: "done" },
  ]);
  await rm(failing);

  const queue = { enabled: true, maxActive: 1, maxDownloads: 1, maxSeeds: 1 };
  success(await client.settings.patch({ queue }));
  success(await client.bulk.post({ action: "resume", ids: [second.id, third.id] }));
  await waitForTorrent(client, second.id, (torrent) => torrent.status === "seeding");
  await Bun.write(failing, second.id);
  expect(success(await client.bulk.post({ action: "resume", ids: [first.id] })).results).toEqual([
    { id: first.id, outcome: "done" },
  ]);
  await waitForTorrent(client, first.id, (torrent) => torrent.status === "seeding");
  await rm(failing);
}, 60_000);

test("a waiting verification follows single checks and keeps only its own failure", async () => {
  await using first = await peer(undefined, "First.mkv");
  await using second = await peer(undefined, "Second.mkv");
  await using app = await application({ entry: "tests/helpers/servers/engine-removals-server.ts" });
  const { client } = await app.start();
  await seed(client, [first, second]);
  const held = join(app.directory, "state", "held-removal");
  const failing = join(app.directory, "state", "failed-removal");
  const ids = [first.id, second.id];
  const one = client.torrents({ id: second.id });

  await Bun.write(held, first.id);
  success(await client.bulk.post({ action: "verify", ids }));
  await waitForTorrent(client, first.id, (torrent) => torrent.status === "checking");
  expect(success(await one.get()).awaitingVerification).toBe(true);
  success(await one.verify.post());
  expect(success(await one.get())).toMatchObject({
    awaitingVerification: false,
    verificationError: null,
  });
  const repeated = await client.bulk.post({ action: "verify", ids: [first.id] });
  expect(repeated.data?.results).toMatchObject([{ id: first.id, outcome: "failed", status: 409 }]);
  await rm(held);
  const verified = await waitForTorrent(
    client,
    first.id,
    (torrent) => torrent.status === "seeding",
  );
  expect(verified.verificationError).toBeNull();

  await waitForTorrent(client, second.id, (torrent) => torrent.status === "seeding");
  await Bun.write(failing, second.id);
  success(await client.bulk.post({ action: "verify", ids }));
  await waitForTorrent(client, second.id, (torrent) => torrent.verificationError !== null);
  expect(success(await client.torrents({ id: first.id }).get()).verificationError).toBeNull();
  await rm(failing);
  success(await one.repair.post());
  expect(success(await one.get()).verificationError).toBeNull();
}, 60_000);

test("a retried bulk deletion of torrents sharing files deletes nothing added since", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  await seed(client, [source]);
  const reused = await reuseTorrent(app.directory, [{ bytes: source.bytes, path: "renamed.mkv" }]);
  success(
    await client.torrents.reuse.post({
      destinationId: "default",
      files: [{ index: 0, sourcePath: source.filename }],
      operationId: crypto.randomUUID(),
      paused: false,
      sourceId: source.id,
      torrent: reused.torrent,
    }),
  );
  await waitForTorrent(client, reused.id, (torrent) => torrent.status === "seeding");
  const host = success(await client.torrents({ id: reused.id }).host.get());
  const original = join(app.downloadPath, source.filename);
  const linked = join(host.savePath, host.files[0]?.path ?? "missing");
  expect(await read(linked)).toEqual(source.bytes);
  await Bun.write(join(app.downloadPath, "notes.txt"), "Keep this file");

  const ids = [source.id, reused.id];
  const torrents = await selected(client, ids);
  const remove = () =>
    client.bulk.post(
      { action: "remove", deleteFiles: true, torrents },
      { headers: { "idempotency-key": "one-deletion" } },
    );
  const done = ids.map((id) => ({ id, outcome: "done" as const }));
  expect(success(await remove()).results).toEqual(done);
  expect(await Bun.file(original).exists()).toBe(false);
  expect(await Bun.file(linked).exists()).toBe(false);
  expect(await Bun.file(join(app.downloadPath, "notes.txt")).text()).toBe("Keep this file");
  expect(success(await remove()).results).toEqual(done);

  await seed(client, [source]);
  const retried = await remove();
  expect(retried.status).toBe(207);
  expect(retried.data?.results).toMatchObject([
    { id: source.id, outcome: "failed", status: 409 },
    { id: reused.id, outcome: "done" },
  ]);
  expect(await read(original)).toEqual(source.bytes);
}, 60_000);

test("revoking a device stops its bulk deletion before the next torrent", async () => {
  await using first = await peer(undefined, "First.mkv");
  await using second = await peer(undefined, "Second.mkv");
  await using third = await peer(undefined, "Third.mkv");
  await using app = await application({ entry: "tests/helpers/servers/engine-removals-server.ts" });
  const { client, url } = await app.start();
  await seed(client, [first, second, third]);
  const { device, owner, phone } = await pairPhone(
    { client, url },
    { canDeleteFiles: true, role: "management" },
  );
  const held = join(app.directory, "state", "held-removal");
  await Bun.write(held, second.id);
  const torrents = await selected(owner, [first.id, second.id, third.id]);
  const deletion = phone.bulk.post({ action: "remove", deleteFiles: true, torrents });
  await waitFor(
    async () => success(await owner.state.get()).torrents,
    (library) => library.every((torrent) => torrent.id !== first.id),
  );
  success(await device.delete());
  await rm(held);
  const result = await deletion;
  expect(result.status).toBe(207);
  expect(result.data?.results).toMatchObject([
    { id: first.id, outcome: "done" },
    { id: second.id, outcome: "done" },
    { id: third.id, outcome: "failed", status: 403 },
  ]);
  expect(success(await owner.state.get()).torrents.map(({ id }) => id)).toEqual([third.id]);
  expect(await read(join(app.downloadPath, third.filename))).toEqual(third.bytes);
}, 60_000);
