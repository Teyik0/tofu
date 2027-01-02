import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeSync, openSync, writeSync } from "node:fs";
import { readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { completedLibrary, smallFile } from "../helpers/completed-library";
import { flushedLogs } from "../helpers/logs";
import { waitFor } from "../helpers/poll";
import {
  breakDisk,
  defaultDurability,
  holdDisk,
  loseUnsyncedSaves,
  repairDisk,
  syncing,
  syncs,
} from "../helpers/power-cut";
import { smallVolume, smallVolumeSupported } from "../helpers/small-volume";
import { torrentFile } from "../helpers/torrent-files";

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
  expect(new Headers(refused.headers).get("content-type")).toContain("application/problem+json");
  expect(JSON.stringify(refused.error)).toContain("could not write this change to the disk");
  expect(await paused(server)).toEqual([torrent.id]);
  const size = await server.client
    .torrents({ id: torrent.id })
    .files({ index: "0" })
    .stream({ name: torrent.name })
    .head();
  expect(size.status).toBe(200);
  await Bun.sleep(4000);
  const before = syncs(app.directory);
  await repairDisk(app.directory);
  await waitFor(
    () => syncs(app.directory),
    (count) => count > before,
  );
  const logs = await waitFor(
    () => flushedLogs(app.directory, server.url),
    (text) => text.includes("flush-recovered"),
  );
  expect(logs.match(/"operation": ?"flush"/gu)).toHaveLength(1);
  expect(logs.match(/"operation": ?"flush-recovered"/gu)).toHaveLength(1);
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
    await using app = await application({ entry });
    await using volume = await smallVolume();
    const database = join(volume.path, "tofu.sqlite");
    const env = { DATABASE_URL: database };
    let server = await app.start({ env });
    const { id } = success(
      await server.client.torrents.post({
        paused: false,
        source: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Waiting",
      }),
    );
    await waitFor(
      async () => success(await server.client.torrents({ id }).get()),
      ({ activeSeconds }) => activeSeconds > 0,
    );
    const filler = join(volume.path, "filler");
    fill(filler);
    const refused = await pause(server, id);
    expect(refused.status).toBe(500);
    expect(await paused(server)).toEqual([id]);
    await rm(filler);
    await waitFor(
      () => storedPause(database, id),
      (stored) => stored === 1,
      20_000,
    );
    success(await server.client.settings.patch({ downloadLimit: 1024 * 1024 }));
    await loseUnsyncedSaves(app.directory, server, volume.path);

    server = await app.start({ env });
    expect(await paused(server)).toEqual([id]);
    await server.stop();
  },
  60_000,
);

test("a file replaced while a deletion waits for the disk survives it", async () => {
  await using app = await application({ entry });
  const [torrent] = await completedLibrary(app, [smallFile()], { verified: true });
  if (!torrent) {
    throw new Error("The library has one torrent");
  }
  const server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: torrent.id }).get()),
    ({ status }) => status === "seeding",
  );
  const release = await holdDisk(app.directory);
  const early = pause(server, torrent.id);
  await waitFor(
    () => paused(server),
    (ids) => ids.length === 1,
  );
  const removal = server.client.torrents({ id: torrent.id }).delete({ deleteFiles: true });
  await Bun.sleep(3000);
  const path = join(app.downloadPath, torrent.name);
  const replacement = join(app.directory, "replacement");
  await Bun.write(replacement, "My own file");
  await rename(replacement, path);
  await release();
  success(await early);
  expect((await removal).status).toBe(409);
  expect(await readFile(path, "utf8")).toBe("My own file");
});

test("a torrent file replaced while its deletion waits for the disk survives it", async () => {
  const torrent = await torrentFile("Watched.mkv");
  await using app = await application({ entry });
  const server = await app.start();
  success(
    await server.client.destinations({ id: "default" }).put({
      autoAddTorrentFiles: true,
      deleteTorrentFileAfterAdd: true,
      downloadPath: app.downloadPath,
      name: "Downloads",
    }),
  );
  const release = await holdDisk(app.directory);
  const path = join(app.downloadPath, "Watched.torrent");
  await Bun.write(path, torrent.file);
  await waitFor(
    async () => success(await server.client.state.get()).torrents.map(({ id }) => id),
    (ids) => ids.includes(torrent.id),
    30_000,
  );
  await Bun.sleep(1000);
  const replacement = join(app.directory, "replacement");
  await Bun.write(replacement, "My own notes");
  await rename(replacement, path);
  await release();
  await Bun.sleep(3000);
  expect(await readFile(path, "utf8")).toBe("My own notes");
}, 60_000);

test("a database that cannot use a write-ahead log is saved at every step", async () => {
  await using app = await application({ entry });
  const [torrent] = await completedLibrary(app, [smallFile()], { verified: true });
  if (!torrent) {
    throw new Error("The library has one torrent");
  }
  const env = { TOFU_TEST_JOURNAL: "delete" };
  let server = await app.start({ env });
  expect(await defaultDurability(app.directory)).toEqual({ fullfsync: 0, synchronous: 2 });
  success(await pause(server, torrent.id));
  await server.kill();

  server = await app.start({ env });
  expect(await paused(server)).toEqual([torrent.id]);
});
