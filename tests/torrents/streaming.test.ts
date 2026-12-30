import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

test("streaming waits for its own disk flush after an earlier reader disconnects", async () => {
  await using source = await peer(4 * 1024 * 1024);
  await using app = await application({ entry: "tests/helpers/servers/deferred-flush-server.ts" });
  const directory = join(app.directory, "state", "flushes");
  await mkdir(directory, { recursive: true });
  const server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 256 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.pieceMap[0] === 1 && (torrent.progress ?? 1) < 1,
  );
  success(await server.client.settings.patch({ downloadLimit: 0 }));
  const client = treaty<Api>(server.url, {
    async onResponse(response) {
      return await response.arrayBuffer();
    },
  }).api;
  const controller = new AbortController();
  const first = client
    .torrents({ id: source.id })
    .files({ index: "0" })
    .stream({ name: source.filename })
    .get({ fetch: { signal: controller.signal }, headers: { range: "bytes=0-1023" } });
  const firstFiles = await waitFor(
    () => readdir(directory),
    (files) => files.some((file) => file.endsWith(".pending")),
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
