import { expect, test } from "bun:test";
import { link } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { completedLibrary, smallFile } from "../helpers/completed-library";
import { waitFor } from "../helpers/poll";
import { damageSilently } from "../helpers/storage";

test.each([false, true])(
  "checking shared files while every place of the engine is taken needs no place, damaged: %p",
  async (damaged) => {
    await using app = await application({ entry: "tests/helpers/servers/few-places-server.ts" });
    const [shared, ...others] = await completedLibrary(app, Array.from({ length: 5 }, smallFile), {
      verified: true,
    });
    if (!shared) {
      throw new Error("The library is empty");
    }
    const path = join(app.downloadPath, shared.name);
    if (damaged) {
      await damageSilently(app.directory, shared.id, { path, position: 1 });
    }
    const { client } = await app.start();
    await waitFor(
      async () => success(await client.state.get()).torrents,
      (torrents) =>
        torrents.length === others.length + 2 &&
        torrents.every(({ status }) => status === "seeding" || status === "queued"),
    );
    await link(path, join(app.directory, shared.name));

    success(await client.torrents({ id: shared.id }).pause.post({}));
    await Bun.sleep(3000);
    success(await client.torrents({ id: shared.id }).verify.post());
    const running = success(await client.state.get()).torrents.filter(
      ({ status }) => status === "seeding",
    );
    expect(running).toHaveLength(2);
    expect(running.filter(({ error, id }) => error !== null || id === shared.id)).toEqual([]);
    expect(success(await client.torrents({ id: shared.id }).host.get()).storageIssue).toEqual(
      damaged ? expect.objectContaining({ paths: [shared.name] }) : null,
    );
  },
  90_000,
);
