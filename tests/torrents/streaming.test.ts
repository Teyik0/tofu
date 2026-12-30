import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { flushedLogs } from "../helpers/logs";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

test("streaming waits for its own disk flush after an earlier reader disconnects", async () => {
  await using source = await peer(4 * 1024 * 1024);
  await using app = await application({ entry: "tests/helpers/servers/deferred-flush-server.ts" });
  const directory = join(app.directory, "state", "flushes");
  await mkdir(directory, { recursive: true });
  const server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 64 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.progress ?? 0) > 0,
  );
  const client = treaty<Api>(server.url, {
    async onResponse(response) {
      return await response.arrayBuffer();
    },
  }).api;
  const controller = new AbortController();
  let answered: number | undefined;
  const first = (async () => {
    const result = await client
      .torrents({ id: source.id })
      .files({ index: "0" })
      .stream({ name: source.filename })
      .get({ fetch: { signal: controller.signal }, headers: { range: "bytes=0-1023" } });
    answered = result.status;
    return result;
  })();
  const { files: firstFiles } = await waitFor(
    async () => ({ answered, files: await readdir(directory) }),
    ({ files }) => files.some((file) => file.endsWith(".pending")),
  );
  const stale = firstFiles.find((file) => file.endsWith(".pending"));
  assert.ok(stale);
  controller.abort();
  const cancelled = await first;
  expect(cancelled.status).not.toBe(206);
  let completed = false;
  const second = (async () => {
    const result = await client
      .torrents({ id: source.id })
      .files({ index: "0" })
      .stream({ name: source.filename })
      .get({ headers: { range: "bytes=0-1023" } });
    completed = true;
    return result;
  })();
  const secondFiles = await waitFor(
    () => readdir(directory),
    (files) => files.filter((file) => file.endsWith(".pending")).length === 2,
  );
  const current = secondFiles.find((file) => file.endsWith(".pending") && file !== stale);
  assert.ok(current);
  await Bun.write(join(directory, stale.replace(".pending", ".release")), "");
  await Bun.sleep(350);
  expect(completed).toBe(false);
  await Bun.write(join(directory, current.replace(".pending", ".release")), "");
  const streamed = await second;
  expect(streamed.error).toBeNull();
  expect(streamed.status).toBe(206);
  if (!(streamed.data instanceof ArrayBuffer)) {
    throw new Error("Expected a binary media range");
  }
  expect(Array.from(new Uint8Array(streamed.data))).toEqual(
    Array.from(source.bytes.subarray(0, 1024)),
  );
});

test("two players of one file each wait for their own disk flush", async () => {
  await using source = await peer(4 * 1024 * 1024);
  await using app = await application({ entry: "tests/helpers/servers/deferred-flush-server.ts" });
  const directory = join(app.directory, "state", "flushes");
  await mkdir(directory, { recursive: true });
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 64 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.progress ?? 0) > 0,
  );
  const answered: number[] = [];
  const play = async (range: string) => {
    const result = await client
      .torrents({ id: source.id })
      .files({ index: "0" })
      .stream({ name: source.filename })
      .get({ headers: { range } });
    answered.push(result.status);
  };
  const players = Promise.all([play("bytes=1048576-1049599"), play("bytes=2097152-2098175")]);
  const { files } = await waitFor(
    async () => ({ answered, files: await readdir(directory) }),
    (current) => current.files.filter((file) => file.endsWith(".pending")).length === 2,
  );
  await Bun.sleep(350);
  expect(answered).toEqual([]);
  await Promise.all(
    files.map((file) => Bun.write(join(directory, file.replace(".pending", ".release")), "")),
  );
  await players;
  expect(answered).toEqual([206, 206]);
}, 60_000);

test("a player gets verified bytes when the engine refuses to reserve them", async () => {
  await using source = await peer(1024 * 1024);
  await using app = await application({ entry: "tests/helpers/servers/deferred-flush-server.ts" });
  const directory = join(app.directory, "state", "flushes");
  await Bun.write(join(directory, "refuse"), "");
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: 64 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const torrent = client.torrents({ id: source.id });
  const { pieceMap } = await waitFor(
    async () => success(await torrent.get()),
    (current) => current.pieceMap.includes(1),
  );
  const start = pieceMap.indexOf(1) * 16_384;
  const response = await fetch(
    `${url}/api/torrents/${source.id}/files/0/stream/${encodeURIComponent(source.filename)}`,
    { headers: { range: `bytes=${start}-${start + 1023}` } },
  );
  expect(response.status).toBe(206);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(
    Buffer.from(source.bytes.subarray(start, start + 1024)),
  );
  const files = await readdir(directory);
  expect(files.some((file) => file.endsWith(".refused"))).toBe(true);
  expect(files.some((file) => file.endsWith(".pending"))).toBe(false);
  expect(await flushedLogs(app.directory, url)).toContain("refused to prioritize playback");
}, 60_000);

test("a player gets its first bytes from a source slower than the server's own limit", async () => {
  await using source = await peer(1024 * 1024);
  await using app = await application({ entry: "tests/helpers/servers/deferred-flush-server.ts" });
  const directory = join(app.directory, "state", "flushes");
  await mkdir(directory, { recursive: true });
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: 64 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.progress ?? 0) > 0,
  );
  const link = success(await client["media-links"].post({ fileIndex: 0, torrentId: source.id }));
  const started = performance.now();
  const players = [
    `${url}/api/torrents/${source.id}/files/0/stream/${encodeURIComponent(source.filename)}`,
    link.url,
  ].map(async (address) => {
    const response = await fetch(address, { headers: { range: "bytes=0-1023" } });
    return { bytes: Buffer.from(await response.arrayBuffer()), status: response.status };
  });
  const played = Promise.allSettled(players);
  const files = await waitFor(
    () => readdir(directory),
    (names) => names.filter((name) => name.endsWith(".pending")).length === 2,
  );
  await Bun.sleep(16_000);
  await Promise.all(
    files.map((file) => Bun.write(join(directory, file.replace(".pending", ".release")), "")),
  );
  const value = { bytes: Buffer.from(source.bytes.subarray(0, 1024)), status: 206 };
  expect(await played).toEqual([
    { status: "fulfilled", value },
    { status: "fulfilled", value },
  ]);
  expect(performance.now() - started).toBeGreaterThan(16_000);
}, 60_000);

test("a player waits only for the bytes it asks for", async () => {
  const size = 6 * 1024 * 1024;
  await using seed = await application();
  const season = await seededSeason(seed, {
    "Episode 1.mkv": Buffer.alloc(5000, 117),
    "Episode 2.mkv": Buffer.alloc(size, 118),
    "Episode 3.mkv": Buffer.alloc(size, 119),
  });
  await using app = await application();
  const { client } = await app.start();
  const torrent = client.torrents({ id: season.id });
  success(await client.settings.patch({ downloadLimit: 256 * 1024 }));
  success(await client.torrents.file.post({ file: season.file, paused: "false" }));
  await season.connect(client);
  await waitFor(
    async () => success(await torrent.get()),
    ({ progress }) => (progress ?? 0) > 0,
  );
  const play = async (index: string, range: string) =>
    await torrent
      .files({ index })
      .stream({ name: `Episode ${Number(index) + 1}.mkv` })
      .get({ headers: { range } });

  const start = await play("2", "bytes=0-131071");
  expect(start.status).toBe(206);
  expect(success(await torrent.get()).progress).toBeLessThan(0.4);
  const seek = await play("2", "bytes=262144-263167");
  expect(seek.status).toBe(206);
  expect(success(await torrent.get()).progress).toBeLessThan(0.4);

  expect((await play("0", "bytes=0-1023")).status).toBe(206);
  await waitFor(
    async () => success(await torrent.get()),
    ({ files }) => files[0]?.progress === 1,
  );
  success(await client.settings.patch({ downloadLimit: 1024 }));
  let waiting = true;
  const slow = (async () => {
    await play("2", "bytes=5242880-5308415");
    waiting = false;
  })();
  await Bun.sleep(500);
  expect((await play("0", "bytes=0-1023")).status).toBe(206);
  expect(waiting).toBe(true);
  success(await client.settings.patch({ downloadLimit: 0 }));
  await slow;
}, 90_000);

test("a skipped file is refused with its reason, and plays once it is selected", async () => {
  const size = 1024 * 1024;
  await using seed = await application();
  const season = await seededSeason(seed, {
    "Episode 1.mkv": Buffer.alloc(size, 117),
    "Episode 2.mkv": Buffer.alloc(size, 118),
  });
  await using app = await application();
  const { client } = await app.start();
  const torrent = client.torrents({ id: season.id });
  success(await client.torrents.file.post({ file: season.file, paused: "true" }));
  success(await torrent.files({ index: "1" }).put({ priority: "skip" }));
  success(await torrent.resume.post());
  await season.connect(client);
  await waitFor(
    async () => success(await torrent.get()),
    ({ status }) => status === "seeding",
  );
  const play = async () =>
    await torrent
      .files({ index: "1" })
      .stream({ name: "Episode 2.mkv" })
      .get({ headers: { range: "bytes=524288-525311" } });
  const refused = await play();
  expect(refused.status).toBe(409);
  expect(refused.error?.value).toMatchObject({
    detail: "This file is skipped. Set its priority to Normal to play it.",
  });
  expect(success(await torrent.get()).files[1]?.downloaded).toBe(0);

  success(await torrent.files({ index: "1" }).put({ priority: "normal" }));
  const played = await waitFor(play, ({ status }) => status === 206);
  expect(played.error).toBeNull();
}, 60_000);
