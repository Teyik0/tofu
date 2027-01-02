import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

test("restart preserves preferences, destinations and partial downloads that can resume", async () => {
  await using source = await peer(512 * 1024);
  await using app = await application();
  let server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 128 * 1024 }));
  const destination = success(
    await server.client.destinations.post({
      downloadPath: join(app.directory, "anime"),
      name: "Anime",
    }),
  );
  success(
    await server.client.torrents.post({
      destinationId: destination.id,
      paused: false,
      source: source.magnet,
    }),
  );
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) > 0 && (torrent.progress ?? 1) < 1,
  );
  success(await server.client.torrents({ id: source.id }).pause.post({}));
  const before = success(await server.client.torrents({ id: source.id }).get());
  await server.stop();
  server = await app.start();
  const state = success(await server.client.state.get());
  expect(state.torrents).toHaveLength(1);
  expect(state.torrents[0]?.destinationId).toBe(destination.id);
  const settings = success(await server.client.settings.get());
  expect(settings.downloadLimit).toBe(128 * 1024);
  const after = success(await server.client.torrents({ id: source.id }).get());
  expect(after.status).toBe("paused");
  expect(after.downloaded).toBe(before.downloaded);
  success(await server.client.torrents({ id: source.id }).resume.post({}));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
});

test("every completed torrent keeps serving its data after a restart, beyond the engine's default of five seeds", async () => {
  await using seed = await application();
  let owner = await seed.start();
  const { client: creator } = owner;
  const shared = await Promise.all(
    Array.from({ length: 8 }, async (_, index) => {
      const path = join(seed.downloadPath, `Shared ${index}.bin`);
      await Bun.write(path, randomBytes(64 * 1024));
      const { torrent } = success(
        await creator["torrent-creation"].post({
          comment: "",
          path,
          pieceSize: "16384",
          private: false,
          startSeeding: true,
          trackers: [],
        }),
      );
      const { infoHash } = await parseTorrent(new Uint8Array(await torrent.arrayBuffer()));
      return { id: infoHash, torrent };
    }),
  );
  await owner.stop();
  owner = await seed.start();
  await waitFor(
    async () => success(await owner.client.state.get()).torrents,
    (torrents) => torrents.length === 8 && torrents.every((row) => row.status === "seeding"),
  );
  await Bun.sleep(2000);
  await using download = await application();
  const { client } = await download.start();
  const { port } = success(await owner.client.host.get()).session;
  await Promise.all(
    shared.map(async ({ id, torrent }) => {
      success(await client.torrents.file.post({ file: torrent, paused: "false" }));
      success(await client.torrents({ id }).peers.post({ peer: `127.0.0.1:${port}` }));
    }),
  );
  await waitFor(
    async () => success(await client.state.get()).torrents,
    (torrents) => torrents.length === 8 && torrents.every((row) => row.status === "seeding"),
    20_000,
  );
  const served = success(await owner.client.state.get()).torrents;
  expect(served.filter((row) => row.storageIssue !== null)).toEqual([]);
}, 90_000);
