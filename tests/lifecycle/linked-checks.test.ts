import { expect, test } from "bun:test";
import { link } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { completedLibrary, smallFile } from "../helpers/completed-library";
import { waitFor } from "../helpers/poll";
import { damageFile } from "../helpers/storage";

test.each([false, true])(
  "checking shared files while every place of the engine is taken waits for a place, damaged: %p",
  async (damaged) => {
    await using app = await application({ entry: "tests/helpers/servers/few-places-server.ts" });
    const [shared, ...others] = await completedLibrary(app, Array.from({ length: 5 }, smallFile), {
      verified: true,
    });
    if (!shared) {
      throw new Error("The library is empty");
    }
    const { client } = await app.start();
    const library = await waitFor(
      async () => success(await client.state.get()).torrents,
      (torrents) =>
        torrents.length === others.length + 2 &&
        torrents.every(({ status, waitingToSeed }) => status === "seeding" || waitingToSeed),
    );
    const path = join(app.downloadPath, shared.name);
    await link(path, join(app.directory, shared.name));
    if (damaged) {
      await damageFile(path, 1);
    }
    const read = async (id: string) => success(await client.torrents({ id }).get());

    const checking = client.torrents({ id: shared.id }).verify.post();
    await Bun.sleep(3000);
    expect(await read(shared.id)).toMatchObject({
      status: "checking",
      ...(damaged ? {} : { error: null }),
    });
    await Promise.all(
      library
        .filter(({ id }) => id !== shared.id)
        .map(async ({ id }) => success(await client.torrents({ id }).pause.post({}))),
    );
    success(await checking);
    expect(success(await client.torrents({ id: shared.id }).host.get()).storageIssue).toEqual(
      damaged ? expect.objectContaining({ paths: [shared.name] }) : null,
    );
  },
  90_000,
);
