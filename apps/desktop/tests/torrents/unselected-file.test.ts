import { expect, test } from "bun:test";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { verifiedRecords } from "../helpers/storage";

const pack = {
  "Episode 1.mkv": Buffer.alloc(1_053_576, 1),
  "Notes.nfo": Buffer.alloc(2000, 2),
  "Season.mkv": Buffer.alloc(1_053_576, 3),
};

type Application = Awaited<ReturnType<typeof application>>;

async function finishedPack(seed: Application, app: Application, unselect: "before" | "after") {
  const season = await seededSeason(seed, pack);
  let server = await app.start();
  const torrent = () => server.client.torrents({ id: season.id });
  const detail = async () => success(await torrent().get());
  const unselectNotes = async () =>
    success(
      await waitFor(
        async () => await torrent().files({ index: "1" }).put({ priority: "skip" }),
        ({ status }) => status !== 409,
      ),
    );
  success(await server.client.torrents.file.post({ file: season.file, paused: "true" }));
  if (unselect === "before") {
    await unselectNotes();
  }
  success(await torrent().resume.post());
  await season.connect(server.client);
  await waitFor(detail, ({ status }) => status === "seeding");
  if (unselect === "after") {
    await unselectNotes();
  }
  await waitFor(
    () => Promise.resolve(verifiedRecords(app.directory, season.id)),
    (files) => files.length === (unselect === "after" ? 3 : 2) && files.every(Boolean),
    30_000,
  );
  return {
    id: season.id,
    path: (name: keyof typeof pack) => join(app.downloadPath, "Season", name),
    async restarted() {
      server = await app.start();
      return await waitFor(
        detail,
        ({ status, storageIssue }) => status === "seeding" || storageIssue !== null,
        30_000,
      );
    },
    stop: async () => await server.stop(),
  };
}

test("a finished pack without its small file seeds again after a restart, and still misses a deleted file", async () => {
  await using seed = await application();
  await using app = await application();
  const season = await finishedPack(seed, app, "before");
  const path = season.path("Episode 1.mkv");
  const { mtimeMs } = await stat(path);
  await season.stop();

  expect(await season.restarted()).toMatchObject({
    error: null,
    status: "seeding",
    storageIssue: null,
  });
  expect(await Bun.file(season.path("Notes.nfo")).exists()).toBe(false);
  expect(pack["Episode 1.mkv"].equals(await Bun.file(path).bytes())).toBe(true);
  expect((await stat(path)).mtimeMs).toBe(mtimeMs);
  await season.stop();

  await rm(path);
  expect(await season.restarted()).toMatchObject({ storageIssue: { kind: "missing-files" } });
}, 90_000);

test("a finished pack seeds after a restart and keeps a file that was unselected later", async () => {
  await using seed = await application();
  await using app = await application();
  const season = await finishedPack(seed, app, "after");
  const path = season.path("Notes.nfo");
  const { mtimeMs } = await stat(path);
  await season.stop();

  expect(await season.restarted()).toMatchObject({
    error: null,
    progress: 1,
    status: "seeding",
    storageIssue: null,
  });
  expect(pack["Notes.nfo"].equals(await Bun.file(path).bytes())).toBe(true);
  expect((await stat(path)).mtimeMs).toBe(mtimeMs);
}, 90_000);
