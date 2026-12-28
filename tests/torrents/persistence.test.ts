import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

test.each(["raw", "wrapped"])(
  "a full database pauses downloads and retries unsaved state (%s)",
  async (mode) => {
    await using source = await peer(8 * 1024 * 1024);
    await using app = await application({
      entry: "tests/helpers/servers/failed-checkpoint-server.ts",
    });
    const server = await app.start();
    success(await server.client.torrents.post({ paused: true, source: source.magnet }));
    success(
      await server.client.torrents({ id: source.id }).options.patch({ downloadLimit: 16_384 }),
    );
    success(await server.client.torrents({ id: source.id }).resume.post({}));
    await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      (detail) => detail.downloaded !== null && detail.downloaded > 0,
    );
    const failure = join(app.directory, "state", "sqlite-full");
    await Bun.write(failure, mode);
    const paused = await waitFor(
      async () =>
        success(await server.client.state.get()).torrents.find((entry) => entry.id === source.id),
      (detail) =>
        detail?.status === "paused" && detail.error?.includes("database is full") === true,
      15_000,
    );
    expect(paused?.error).toContain("Free space");
    using database = new Database(join(app.directory, "state", "tofu.sqlite"));
    const beforeRetry = database
      .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
      .get(source.id);
    if (!beforeRetry) {
      throw new Error("The torrent must remain persisted after the failed transaction");
    }
    expect(JSON.parse(beforeRetry.value).paused).toBe(false);
    expect(JSON.parse(beforeRetry.value).detail.error).toBeNull();
    await rm(failure);
    await waitFor(
      () =>
        database
          .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
          .get(source.id),
      (row) => row !== null && JSON.parse(row.value).detail.error === paused?.error,
      15_000,
    );
    success(await server.client.torrents({ id: source.id }).resume.post({}));
    const resumed = success(await server.client.torrents({ id: source.id }).get());
    expect(resumed.error).toBeNull();
    expect(resumed.status).not.toBe("paused");
  },
  60_000,
);

test("an app that ends while its torrents are stopping keeps their totals and states", async () => {
  await using source = await peer();
  await using paused = await peer(undefined, "Example - 02.mkv");
  await using app = await application({
    entry: "tests/helpers/servers/exit-while-stopping-server.ts",
  });
  let server = await app.start();
  const read = async (id: string) => success(await server.client.torrents({ id }).get());
  for (const { id, magnet } of [source, paused]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent finishes before the next one starts.
    success(await server.client.torrents.post({ paused: false, source: magnet }));
    await waitFor(
      () => read(id),
      (torrent) => torrent.status === "seeding",
    );
  }
  success(await server.client.torrents({ id: paused.id }).pause.post());
  using database = new Database(join(app.directory, "state", "tofu.sqlite"), { readonly: true });
  const saved = () => {
    const row = database
      .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
      .get(source.id);
    return (JSON.parse(row?.value ?? "{}") as StoredEntry).detail.activeSeconds;
  };
  const first = await waitFor(saved, (seconds) => seconds > 0);
  const before = await waitFor(
    () => read(source.id),
    (torrent) => torrent.activeSeconds > first + 3,
  );
  await server.stop();
  expect(saved()).toBeGreaterThanOrEqual(before.activeSeconds);
  server = await app.start();
  const after = await waitFor(
    () => read(source.id),
    (torrent) => torrent.status === "seeding",
  );
  expect(after.activeSeconds).toBeGreaterThanOrEqual(before.activeSeconds);
  expect(after.received).toBe(before.received);
  expect((await read(paused.id)).status).toBe("paused");
}, 60_000);
