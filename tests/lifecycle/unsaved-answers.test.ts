import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeSync, openSync, writeSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { completedLibrary, smallFile } from "../helpers/completed-library";
import { waitFor } from "../helpers/poll";
import {
  breakDisk,
  holdDisk,
  loseUnsyncedSaves,
  repairDisk,
  syncing,
  syncs,
} from "../helpers/power-cut";
import { smallVolume, smallVolumeSupported } from "../helpers/small-volume";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;

const entry = "tests/helpers/servers/power-cut-server.ts";

const pause = ({ client }: Server, id: string) => client.torrents({ id }).pause.post({});

async function paused({ client }: Server) {
  const { torrents } = success(await client.state.get());
  return torrents.filter(({ status }) => status === "paused").map(({ id }) => id);
}

test("an action made while the disk is already writing waits for the next write", async () => {
  await using app = await application({ entry });
  const [first, second] = await completedLibrary(app, [smallFile(), smallFile()], {
    verified: true,
  });
  if (!(first && second)) {
    throw new Error("The library has two torrents");
  }
  let server = await app.start();
  const release = await holdDisk(app.directory);
  const early = pause(server, first.id);
  await waitFor(
    () => syncing(app.directory),
    (held) => held,
  );
  let answered = false;
  const late = (async () => {
    const answer = await pause(server, second.id);
    answered = true;
    return answer;
  })();
  await waitFor(
    () => paused(server),
    (ids) => ids.length === 2,
  );
  await Bun.sleep(500);
  expect(answered).toBe(false);
  await release();
  success(await early);
  success(await late);
  await loseUnsyncedSaves(app.directory, server);

  server = await app.start();
  expect((await paused(server)).sort()).toEqual([first.id, second.id].sort());
});

test("an action is not confirmed while the disk refuses to save, and is saved once it works again", async () => {
  await using app = await application({ entry });
  const [torrent] = await completedLibrary(app, [smallFile()], { verified: true });
  if (!torrent) {
    throw new Error("The library has one torrent");
  }
  let server = await app.start();
  await breakDisk(app.directory);
  const refused = await pause(server, torrent.id);
  expect(refused.status).toBe(500);
  expect(JSON.stringify(refused.error)).toContain("could not write this change to the disk");
  expect(await paused(server)).toEqual([torrent.id]);
  const before = syncs(app.directory);
  await repairDisk(app.directory);
  await waitFor(
    () => syncs(app.directory),
    (count) => count > before,
  );
  await loseUnsyncedSaves(app.directory, server);

  server = await app.start();
  expect(await paused(server)).toEqual([torrent.id]);
});

function storedPause(path: string, id: string) {
  using database = new Database(path, { readonly: true });
  return database
    .query<{ paused: number }, [string]>(
      "SELECT json_extract(value, '$.paused') AS paused FROM torrents WHERE id = ?",
    )
    .get(id)?.paused;
}

function fill(path: string) {
  using file = new DisposableStack();
  const descriptor = openSync(path, "w");
  file.defer(() => closeSync(descriptor));
  for (const size of [1024 * 1024, 4096, 512]) {
    const block = new Uint8Array(size);
    let written = size;
    while (written === size) {
      try {
        written = writeSync(descriptor, block);
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("ENOSPC");
        written = 0;
      }
    }
  }
}

test.skipIf(!smallVolumeSupported)(
  "an action is not confirmed while the disk of the database is full, and is saved once it has room",
  async () => {
    await using app = await application();
    await using volume = await smallVolume();
    const [torrent] = await completedLibrary(app, [smallFile()], { verified: true });
    if (!torrent) {
      throw new Error("The library has one torrent");
    }
    const database = join(volume.path, "tofu.sqlite");
    await copyFile(join(app.directory, "state", "tofu.sqlite"), database);
    const env = { DATABASE_URL: database };
    let server = await app.start({ env });
    await waitFor(
      async () => success(await server.client.torrents({ id: torrent.id }).get()),
      ({ status }) => status === "seeding",
    );
    const filler = join(volume.path, "filler");
    fill(filler);
    const refused = await pause(server, torrent.id);
    expect(refused.status).toBe(500);
    expect(await paused(server)).toEqual([torrent.id]);
    await rm(filler);
    await waitFor(
      () => storedPause(database, torrent.id),
      (stored) => stored === 1,
      20_000,
    );
    await server.kill();

    server = await app.start({ env });
    expect(await paused(server)).toEqual([torrent.id]);
    await server.stop();
  },
  60_000,
);
