import { expect, test } from "bun:test";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { torrentFiles } from "../helpers/torrent-files";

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

test("torrents that wait for a free engine slot are shown as queued and start when one is freed", async () => {
  const torrents = await torrentFiles(
    Array.from({ length: 30 }, (_, index) => `Seed ${index}.mkv`),
  );
  await using app = await application();
  let server = await app.start();
  const library = join(app.directory, "library");
  await Promise.all(torrents.map(({ bytes, name }) => Bun.write(join(library, name), bytes)));
  for (const { file, id } of torrents) {
    // biome-ignore lint/performance/noAwaitInLoops: Each file is checked before the next one is added.
    success(await server.client.torrents.file.post({ file, paused: "true" }));
    success(await server.client.torrents({ id }).locate.post({ downloadPath: library }));
  }
  success(await server.client.bulk.post({ action: "resume" }));

  async function settledStatuses(expected: Record<string, number>) {
    const { torrents: rows } = await waitFor(
      async () => success(await server.client.state.get({ query: { detail: "false" } })),
      (state) =>
        Object.entries(expected).every(
          ([status, count]) =>
            state.torrents.filter((torrent) => torrent.status === status).length === count,
        ),
      30_000,
    );
    expect(rows.filter((torrent) => torrent.progress !== 1)).toEqual([]);
    return rows;
  }

  const first = await settledStatuses({ queued: 2, seeding: 28 });
  const [resumed] = first.filter((torrent) => torrent.status === "queued");
  if (!resumed) {
    throw new Error("No torrent waits for a slot");
  }
  for (let round = 0; round < 10; round += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Each round resumes the torrent that the previous one left waiting.
    success(await server.client.torrents({ id: resumed.id }).pause.post());
    const resuming = server.client.torrents({ id: resumed.id }).resume.post();
    await settledStatuses({ paused: 0, queued: 2, seeding: 28 });
    success(await resuming);
    success(await server.client.torrents({ id: resumed.id }).get());
    await settledStatuses({ paused: 0, queued: 2, seeding: 28 });
  }
  await server.stop();
  server = await app.start();
  const rows = await settledStatuses({ queued: 2, seeding: 28 });
  const seeding = rows.filter((torrent) => torrent.status === "seeding").slice(0, 2);
  const waiting = rows.filter((torrent) => torrent.status === "queued");
  await Promise.all(
    seeding.map(async ({ id }) => success(await server.client.torrents({ id }).pause.post())),
  );
  const started = await settledStatuses({ paused: 2, queued: 0, seeding: 28 });
  for (const { id } of waiting) {
    expect(started.find((torrent) => torrent.id === id)?.status).toBe("seeding");
  }
}, 90_000);
