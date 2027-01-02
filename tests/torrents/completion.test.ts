import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { openDatabase } from "../helpers/database";
import { flushedLogs } from "../helpers/logs";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { webhookReceiver } from "../helpers/webhook-receiver";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

async function seeding(client: Client, id: string) {
  return await waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding",
  );
}

test("a download completes once across rechecks, locates, restarts, upgrades and re-added data", async () => {
  await using source = await peer();
  await using receiver = webhookReceiver();
  await using app = await application();
  let server = await app.start();
  expect(success(await server.client["completion-webhook"].get())).toEqual({
    lastDelivery: null,
    url: null,
  });
  success(await server.client["completion-webhook"].put({ url: receiver.url }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(server.client, source.id);
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count === 1,
  );
  expect(receiver.state.deliveries[0]).toEqual({
    body: {
      event: "torrent.completed",
      id: expect.any(String),
      torrent: {
        category: "Downloads",
        completedAt: expect.any(Number),
        contentPath: join(app.downloadPath, source.filename),
        files: 1,
        infoHash: source.id,
        name: source.filename,
        pendingMoveTo: null,
        savePath: app.downloadPath,
        size: source.bytes.length,
        tags: [],
      },
    },
    contentType: "application/json",
  });
  success(await server.client.torrents({ id: source.id }).verify.post());
  await seeding(server.client, source.id);
  const located = join(app.directory, "located");
  await Bun.write(join(located, source.filename), source.bytes);
  for (const downloadPath of [located, app.downloadPath]) {
    // biome-ignore lint/performance/noAwaitInLoops: The files are located in the second folder after the first one.
    success(await server.client.torrents({ id: source.id }).locate.post({ downloadPath }));
    await seeding(server.client, source.id);
  }
  await server.stop();
  using database = openDatabase(app.directory);
  database.run(
    "UPDATE torrents SET value = json_remove(value, '$.completion', '$.finalRoot', '$.detail.finalPath')",
  );
  database.close();
  server = await app.start();
  expect(success(await server.client["completion-webhook"].get()).url).toBe(receiver.url);
  await seeding(server.client, source.id);
  success(await server.client.torrents({ id: source.id }).verify.post());
  await seeding(server.client, source.id);
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: false }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(server.client, source.id);
  await Bun.sleep(2500);
  expect(receiver.state.deliveries).toHaveLength(1);
});

test("verifying a finished torrent repeats nothing that the end of its download did", async () => {
  await using source = await peer();
  await using receiver = webhookReceiver();
  await using app = await application();
  const { client } = await app.start();
  const torrent = client.torrents({ id: source.id });
  const limits = { inactiveMinutes: -1, ratio: -1 };
  success(await client["completion-webhook"].put({ url: receiver.url }));
  success(
    await client.settings.patch({
      incompletePath: join(app.directory, "incomplete"),
      seeding: { ...limits, action: "remove", minutes: 60 },
    }),
  );
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const outcome = async () => {
    const { completedAt, seedLimitReached } = success(await torrent.get());
    const { finalPath, savePath } = success(await torrent.host.get());
    const { ino, mtimeMs } = await stat(join(app.downloadPath, source.filename));
    const removals = success(await client.seeding.removals.get());
    const { deliveries } = receiver.state;
    return {
      completedAt,
      deliveries,
      finalPath,
      ino,
      mtimeMs,
      removals,
      savePath,
      seedLimitReached,
    };
  };
  await waitFor(
    async () => success(await torrent.get()).seedSeconds,
    (seconds) => receiver.state.deliveries.length > 0 && seconds >= 2,
  );
  const finished = structuredClone(await outcome());
  expect(finished).toMatchObject({
    completedAt: expect.any(Number),
    deliveries: [expect.anything()],
    finalPath: null,
    removals: [],
    savePath: app.downloadPath,
  });
  const { seedSeconds } = success(await torrent.get());
  success(await torrent.verify.post());
  await seeding(client, source.id);
  success(await torrent.verify.post());
  expect((await seeding(client, source.id)).seedSeconds).toBeGreaterThanOrEqual(seedSeconds);
  for (let round = 0; round < 3; round += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Each round reads the files of the same handle again.
    success(await torrent.pause.post());
    success(await torrent.resume.post());
    await seeding(client, source.id);
  }
  await Bun.sleep(2500);
  expect(await outcome()).toEqual(finished);

  success(await client.settings.patch({ seeding: { ...limits, action: "pause", minutes: 0 } }));
  const limited = await waitFor(
    async () => success(await torrent.get()),
    ({ seedLimitReached, status }) => status === "paused" && seedLimitReached !== null,
  );
  success(await torrent.verify.post());
  await Bun.sleep(2500);
  expect(success(await torrent.get())).toMatchObject({
    seedSeconds: limited.seedSeconds,
    status: "paused",
  });
  expect(await outcome()).toEqual({ ...finished, seedLimitReached: limited.seedLimitReached });
}, 60_000);

test("an unfinished download blocked during the upgrade still announces its completion", async () => {
  await using source = await peer();
  await using receiver = webhookReceiver();
  await using app = await application();
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(server.client, source.id);
  await server.stop();
  using database = openDatabase(app.directory);
  database.run(
    `UPDATE torrents SET value = json_set(
      json_remove(value, '$.completion', '$.finalRoot', '$.detail.finalPath'),
      '$.detail.completedAt', NULL,
      '$.detail.seedSeconds', 0,
      '$.detail.error', 'The files changed',
      '$.detail.storageIssue', json('{"detectedAt":1,"kind":"modified-files","message":"The files changed","paths":[]}')
    )`,
  );
  database.close();
  server = await app.start();
  success(await server.client["completion-webhook"].put({ url: receiver.url }));
  await waitFor(
    async () => await server.client.torrents({ id: source.id }).repair.post(),
    (repaired) => repaired.status !== 409,
  );
  await seeding(server.client, source.id);
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count === 1,
  );
}, 60_000);

test("webhook deliveries time out and retry without affecting the torrent", async () => {
  await using source = await peer();
  await using refused = await peer(undefined, "Refused.mkv");
  await using receiver = webhookReceiver();
  receiver.state.answers = ["hang", 503, 204, 410];
  await using app = await application();
  const { client } = await app.start();
  success(await client["completion-webhook"].put({ url: receiver.url }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count === 1,
  );
  expect((await seeding(client, source.id)).error).toBeNull();
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count === 3,
    25_000,
  );
  const sent = receiver.state.deliveries.map((delivery) => JSON.stringify(delivery.body));
  expect(new Set(sent).size).toBe(1);
  await waitFor(
    async () => success(await client["completion-webhook"].get()).lastDelivery,
    (delivery) => delivery?.error === null,
  );
  success(await client.torrents.post({ paused: false, source: refused.magnet }));
  const failed = await waitFor(
    async () => success(await client["completion-webhook"].get()).lastDelivery,
    (delivery) => typeof delivery?.error === "string",
  );
  expect(failed?.error).toBe("The webhook answered HTTP 410");
  expect((await seeding(client, refused.id)).error).toBeNull();
  await Bun.sleep(1500);
  expect(receiver.state.deliveries).toHaveLength(4);
}, 60_000);

test("only the owner reads, changes and tests the completion webhook", async () => {
  await using receiver = webhookReceiver();
  await using app = await application();
  const { client, url } = await app.start();
  expect((await client["completion-webhook"].test.post()).status).toBe(409);
  for (const invalid of ["file:///etc/passwd", "https://user:password@example.org/hook"]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each rejected address is checked against the same unchanged setting.
    expect((await client["completion-webhook"].put({ url: invalid })).status).toBe(422);
  }
  success(await client["completion-webhook"].put({ url: receiver.url }));
  success(await client["completion-webhook"].test.post());
  expect(receiver.state.deliveries[0]?.body).toEqual({
    event: "test",
    id: expect.any(String),
    torrent: null,
  });
  receiver.state.answers = [302];
  expect((await client["completion-webhook"].test.post()).status).toBe(502);
  expect(receiver.state.deliveries).toHaveLength(2);
  expect(success(await client["completion-webhook"].put({ url: null })).url).toBeNull();
  success(await client["completion-webhook"].put({ url: receiver.url }));

  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: true,
      expiresInMinutes: 10,
      label: "Administrator",
      role: "administration",
    }),
  );
  success(
    await client.connections.put({
      enabled: true,
      proxyOrigin: "https://tofu.example.test",
      transport: "proxy",
    }),
  );
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Administrator",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  success(paired);
  const administrator = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  expect((await administrator["completion-webhook"].get()).status).toBe(403);
  expect((await administrator["completion-webhook"].put({ url: null })).status).toBe(403);
  expect((await administrator["completion-webhook"].test.post()).status).toBe(403);
  expect((await administrator.settings.patch({ incompletePath: app.directory })).status).toBe(403);
  expect(JSON.stringify(success(await administrator.settings.get()))).not.toContain(
    "private-webhook-token",
  );
  const logs = await flushedLogs(app.directory, url);
  expect(logs).toContain("/api/completion-webhook");
  expect(logs).not.toContain("private-webhook-token");
});
