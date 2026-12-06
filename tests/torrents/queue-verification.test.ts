import { expect, test } from "bun:test";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

test("restored seeds keep their seed slots throughout a slow storage check", async () => {
  await using source = await peer(4 * 1024 * 1024);
  await using app = await application({
    entry: "tests/helpers/servers/slow-verification-server.ts",
  });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(
    await server.client.settings.patch({
      queue: { enabled: true, maxActive: 1, maxDownloads: 0, maxSeeds: 1 },
    }),
  );
  await server.stop();
  server = await app.start();
  const restored = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expect(restored.progress).toBe(1);
  expect(restored.forceStart).toBe(false);
});

test("finishing verification stops displaced transfers before resuming the verified torrent", async () => {
  await using first = await peer(4 * 1024 * 1024, "First.mkv");
  await using second = await peer(4 * 1024 * 1024, "Second.mkv");
  await using app = await application({
    entry: "tests/helpers/servers/slow-verification-server.ts",
  });
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: first.magnet }));
  success(await client.torrents.post({ paused: false, source: second.magnet }));
  await waitFor(
    async () => success(await client.state.get({ query: { detail: "false" } })).torrents,
    (torrents) =>
      torrents.length === 2 && torrents.every((torrent) => torrent.status === "seeding"),
  );
  const queue = { enabled: true, maxActive: 1, maxDownloads: 1, maxSeeds: 1 };
  success(await client.settings.patch({ queue }));
  expect(success(await client.torrents({ id: second.id }).get()).status).toBe("queued");
  const verification = client.torrents({ id: first.id }).verify.post();
  await waitFor(
    async () => success(await client.torrents({ id: first.id }).get()),
    (torrent) => torrent.status === "checking",
  );
  success(await client.settings.patch({ queue }));
  await waitFor(
    async () => success(await client.torrents({ id: second.id }).get()),
    (torrent) => torrent.status === "checking" || torrent.status === "seeding",
  );
  success(await verification);
  const state = success(await client.state.get({ query: { detail: "false" } }));
  expect(state.torrents.find((torrent) => torrent.id === first.id)?.status).toBe("seeding");
  expect(state.torrents.find((torrent) => torrent.id === second.id)?.status).toBe("queued");
  expect(state.session.active).toBe(1);
});
