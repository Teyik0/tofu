import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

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
