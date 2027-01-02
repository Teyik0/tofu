import { expect, test } from "bun:test";
import {
  chmod,
  copyFile,
  link,
  lstat,
  readdir,
  readFile,
  rename,
  rm,
  truncate,
  utimes,
} from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { interruptedDetach, journalStatuses, markShared } from "../helpers/journal-recovery";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { damageFile, damageFilesSilently, verifiedRecords } from "../helpers/storage";

const pack = {
  "Episode 1.mkv": Buffer.alloc(1_053_576, 1),
  "Episode 2.mkv": Buffer.alloc(1_053_576, 2),
  "Notes.nfo": Buffer.alloc(200_000, 3),
};

type Application = Awaited<ReturnType<typeof application>>;

async function linkedPack(seed: Application, app: Application, skipped?: string) {
  const season = await seededSeason(seed, pack);
  let server = await app.start();
  const torrent = () => server.client.torrents({ id: season.id });
  const detail = async () => success(await torrent().get());
  success(await server.client.torrents.file.post({ file: season.file, paused: "true" }));
  if (skipped !== undefined) {
    const index = (await detail()).files.find(({ name }) => name === skipped)?.index;
    success(
      await waitFor(
        async () =>
          await torrent()
            .files({ index: `${index}` })
            .put({ priority: "skip" }),
        ({ status }) => status !== 409,
      ),
    );
  }
  success(await torrent().resume.post());
  await season.connect(server.client);
  await waitFor(detail, ({ status }) => status === "seeding");
  const folder = join(app.downloadPath, "Season");
  const names = Object.keys(pack).filter((name) => name !== skipped);
  await waitFor(
    () => verifiedRecords(app.directory, season.id),
    (files) => files.length === names.length && files.every(Boolean),
  );
  const library = names.map((name) => join(app.directory, name));
  await Promise.all(names.map((name) => link(join(folder, name), join(app.directory, name))));
  const facts = () =>
    Promise.all(
      library.map(async (path) => {
        const [{ ino, mtimeMs, size }, bytes] = await Promise.all([lstat(path), readFile(path)]);
        return { hash: Bun.hash(bytes), ino, mtimeMs, size };
      }),
    );
  return {
    connect: () => season.connect(server.client),
    detail,
    facts,
    folder,
    id: season.id,
    privateFolders: async () =>
      (await readdir(app.downloadPath)).filter((name) => name.startsWith(".tofu-private-")),
    restart: async (change?: () => Promise<unknown>) => {
      await server.stop();
      await change?.();
      server = await app.start();
    },
    savePath: async () => success(await torrent().host.get()).savePath,
    settings: { patch: (body: { downloadLimit: number }) => server.client.settings.patch(body) },
    torrent,
  };
}

test.each([false, true])(
  "a file deleted from a hard-linked pack comes back with Repair, after a restart: %s",
  async (restarted) => {
    await using seed = await application();
    await using app = await application();
    const shared = await linkedPack(seed, app);
    const before = await shared.facts();
    await rm(join(shared.folder, "Episode 2.mkv"));
    await waitFor(
      shared.detail,
      ({ storageIssue }) => storageIssue?.kind === "missing-files",
      30_000,
    );
    if (restarted) {
      await shared.restart();
    }

    success(await shared.torrent().repair.post());
    await shared.connect();
    const repaired = await waitFor(shared.detail, ({ status }) => status === "seeding", 30_000);
    expect(repaired).toMatchObject({ error: null, progress: 1, storageIssue: null });
    const savePath = await shared.savePath();
    const intact = await Promise.all(
      Object.entries(pack).map(async ([name, bytes]) =>
        bytes.equals(await readFile(join(savePath, "Season", name))),
      ),
    );
    expect(intact).toEqual([true, true, true]);
    expect(await shared.facts()).toEqual(before);
    expect(journalStatuses(app.directory)).toEqual(["done"]);
  },
  90_000,
);

test("Retry storage checks an intact hard-linked pack without copying it", async () => {
  await using seed = await application();
  await using app = await application();
  const shared = await linkedPack(seed, app);
  const before = await shared.facts();
  await shared.restart();
  await waitFor(shared.detail, ({ status }) => status === "seeding");
  const away = join(app.directory, "away");
  success(await shared.torrent().pause.post());
  await rename(app.downloadPath, away);
  expect((await shared.torrent().verify.post()).status).toBe(409);
  expect((await shared.detail()).storageIssue?.kind).toBe("storage-unavailable");
  await rename(away, app.downloadPath);

  success(await shared.torrent().repair.post());
  success(await shared.torrent().resume.post());
  const retried = await waitFor(shared.detail, ({ status }) => status === "seeding", 30_000);
  expect(retried).toMatchObject({ error: null, progress: 1, storageIssue: null });
  expect(await shared.savePath()).toBe(app.downloadPath);
  expect(await shared.privateFolders()).toEqual([]);
  expect(await shared.facts()).toEqual(before);
  expect((await lstat(join(shared.folder, "Episode 1.mkv"))).nlink).toBe(2);
}, 60_000);

test("Retry storage never copies a hard-linked pack whose unselected file is absent", async () => {
  await using seed = await application();
  await using app = await application();
  const shared = await linkedPack(seed, app, "Notes.nfo");
  const before = await shared.facts();
  await shared.restart();
  const restarted = await waitFor(
    shared.detail,
    ({ status, storageIssue }) => status === "seeding" || storageIssue !== null,
  );
  expect(restarted).toMatchObject({ error: null, status: "seeding", storageIssue: null });

  success(await shared.torrent().repair.post());
  success(await shared.torrent().verify.post());
  const verified = await waitFor(shared.detail, ({ status }) => status === "seeding", 30_000);
  expect(verified).toMatchObject({ error: null, storageIssue: null });
  expect(verified.files.filter(({ priority }) => priority !== "skip")).toEqual([
    expect.objectContaining({ progress: 1 }),
    expect.objectContaining({ progress: 1 }),
  ]);
  expect(await shared.savePath()).toBe(app.downloadPath);
  expect(await shared.privateFolders()).toEqual([]);
  expect(await shared.facts()).toEqual(before);
  expect((await lstat(join(shared.folder, "Episode 1.mkv"))).nlink).toBe(2);

  const { index } = verified.files.find(({ name }) => name === "Notes.nfo") ?? {};
  success(
    await shared
      .torrent()
      .files({ index: `${index}` })
      .put({ priority: "normal" }),
  );
  await shared.connect();
  await waitFor(
    shared.detail,
    ({ files, status }) => status === "seeding" && files.every(({ progress }) => progress === 1),
    30_000,
  );
  expect(pack["Notes.nfo"].equals(await readFile(join(shared.folder, "Notes.nfo")))).toBe(true);
  expect(await shared.privateFolders()).toEqual([]);
  expect(await shared.facts()).toEqual(before);
}, 60_000);

test.each([false, true])(
  "Repair gives a damaged pack its own copy while an unselected file is absent, same date: %s",
  async (dated) => {
    await using seed = await application();
    await using app = await application();
    const shared = await linkedPack(seed, app, "Notes.nfo");
    const path = join(shared.folder, "Episode 2.mkv");
    if (dated) {
      await shared.restart(
        async () =>
          await damageFilesSilently(app.directory, shared.id, [
            { path, position: 500_000, record: "Season/Episode 2.mkv" },
          ]),
      );
    } else {
      await damageFile(path, 500_000);
      await waitFor(
        shared.detail,
        ({ storageIssue }) => storageIssue?.kind === "modified-files",
        30_000,
      );
    }
    const before = await shared.facts();

    success(await shared.torrent().verify.post());
    const checked = await shared.detail();
    expect(checked.storageIssue?.kind).toBe("modified-files");
    expect(checked.files.filter(({ progress }) => progress === 1).map(({ name }) => name)).toEqual([
      "Episode 1.mkv",
    ]);
    success(await shared.torrent().repair.post());
    await shared.connect();
    await waitFor(shared.detail, ({ status }) => status === "seeding", 30_000);
    const savePath = await shared.savePath();
    expect(savePath).not.toBe(app.downloadPath);
    for (const name of ["Episode 1.mkv", "Episode 2.mkv"] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: Two small files.
      expect(pack[name].equals(await readFile(join(savePath, "Season", name)))).toBe(true);
    }
    expect(await Bun.file(join(savePath, "Season", "Notes.nfo")).exists()).toBe(false);
    expect(await shared.facts()).toEqual(before);
  },
  90_000,
);

test("Retry storage reports damaged shared data and only Repair separates it", async () => {
  await using seed = await application();
  await using app = await application();
  const shared = await linkedPack(seed, app);
  const away = join(app.directory, "away");
  success(await shared.torrent().pause.post());
  await rename(app.downloadPath, away);
  expect((await shared.torrent().verify.post()).status).toBe(409);
  await damageFile(join(away, "Season", "Episode 2.mkv"), 500_000);
  await rename(away, app.downloadPath);
  const before = await shared.facts();

  expect((await shared.torrent().repair.post()).status).toBe(409);
  expect((await shared.detail()).storageIssue?.kind).toBe("modified-files");
  expect(await shared.savePath()).toBe(app.downloadPath);
  expect(await shared.privateFolders()).toEqual([]);
  expect((await lstat(join(shared.folder, "Episode 1.mkv"))).nlink).toBe(2);

  success(await shared.torrent().repair.post());
  success(await shared.torrent().resume.post());
  await shared.connect();
  await waitFor(shared.detail, ({ status }) => status === "seeding", 30_000);
  const repaired = join(await shared.savePath(), "Season", "Episode 2.mkv");
  expect(pack["Episode 2.mkv"].equals(await readFile(repaired))).toBe(true);
  expect(await shared.facts()).toEqual(before);
}, 60_000);

test.each([
  { content: "the same", kept: false },
  { content: "other", kept: true },
])(
  "a separation stopped by a copy that changed its file number ends when its content is $content",
  async ({ kept }) => {
    await using seed = await application();
    await using app = await application();
    const shared = await linkedPack(seed, app);
    const before = await shared.facts();
    let target = "";
    await shared.restart(async () => {
      markShared(app.directory);
      const interrupted = await interruptedDetach(app.directory, shared.id, { committed: false });
      ({ target } = interrupted);
      const replacement = join(app.directory, "replacement");
      await copyFile(interrupted.source, replacement);
      if (kept) {
        await damageFile(replacement, 500_000);
      }
      await rename(replacement, target);
    });

    await waitFor(
      () => journalStatuses(app.directory),
      ([status]) => kept || status === "failed",
    );
    await waitFor(
      shared.detail,
      ({ status, storageIssue }) =>
        kept ? storageIssue?.kind === "unfinished-operation" : status === "seeding",
      30_000,
    );
    expect(await Bun.file(target).exists()).toBe(kept);
    expect(await shared.privateFolders()).toHaveLength(kept ? 1 : 0);
    expect(await shared.facts()).toEqual(before);
    expect((await lstat(join(shared.folder, "Episode 1.mkv"))).nlink).toBe(2);
  },
  60_000,
);

test.skipIf(process.platform === "win32")(
  "Repair of a hard-linked pack in an unreadable folder answers with the storage problem",
  async () => {
    await using seed = await application();
    await using app = await application();
    const shared = await linkedPack(seed, app);
    const before = await shared.facts();
    await using access = new AsyncDisposableStack();
    access.defer(() => chmod(shared.folder, 0o755));
    await chmod(shared.folder, 0);

    expect((await shared.torrent().repair.post()).status).toBe(409);
    expect((await shared.detail()).storageIssue?.kind).toBe("permission-denied");
    await chmod(shared.folder, 0o755);
    success(await shared.torrent().repair.post());
    await waitFor(shared.detail, ({ status }) => status === "seeding", 30_000);
    expect(await shared.privateFolders()).toEqual([]);
    expect(await shared.facts()).toEqual(before);
  },
  60_000,
);

const unverified = ({ files }: { files: { name: string; progress: number | null }[] }) =>
  files.filter(({ progress }) => progress !== 1).map(({ name }) => name);

const damages = {
  absent: { change: rm, kind: "missing-files" },
  "as short as the download left it": {
    change: async () => undefined,
    kind: "modified-files",
  },
  "damaged at its full size": {
    change: async (path: string) => {
      await truncate(path, 100_000);
      await truncate(path, pack["Episode 2.mkv"].length);
    },
    kind: "modified-files",
  },
  "too short": { change: (path: string) => truncate(path, 100_000), kind: "modified-files" },
} as const;

test.each(
  (
    ["absent", "as short as the download left it", "damaged at its full size", "too short"] as const
  ).flatMap((state) => [
    { restarted: false, state },
    { restarted: true, state },
  ]),
)(
  "a hard-linked pack with an unfinished file that is $state asks for Repair, after a restart: $restarted",
  async ({ restarted, state }) => {
    await using seed = await application();
    await using app = await application();
    const { change, kind } = damages[state];
    const shared = await linkedPack(seed, app, "Episode 2.mkv");
    const unfinished = join(shared.folder, "Episode 2.mkv");
    const episode = async () =>
      (await shared.detail()).files.find(({ name }) => name === "Episode 2.mkv");
    success(await shared.settings.patch({ downloadLimit: 128 * 1024 }));
    success(
      await shared
        .torrent()
        .files({ index: `${(await episode())?.index}` })
        .put({ priority: "normal" }),
    );
    await shared.connect();
    await waitFor(episode, (file) => (file?.downloaded ?? 0) > 200_000, 30_000);
    success(await shared.torrent().pause.post());
    const copy = join(app.directory, "Episode 2.mkv");
    await link(unfinished, copy);
    await (restarted ? shared.restart(() => change(unfinished)) : change(unfinished));
    const before = await shared.facts();
    const partial = await readFile(copy);

    await shared.torrent().resume.post();
    const stopped = await waitFor(shared.detail, ({ error }) => error !== null, 30_000);
    expect(stopped.storageIssue?.kind).toBe(kind);
    expect(unverified(stopped)).toEqual(["Episode 2.mkv"]);

    success(await shared.torrent().verify.post());
    await shared.torrent().resume.post();
    await Bun.sleep(2000);
    const verified = await shared.detail();
    expect(verified.storageIssue?.kind).toBe(kind);
    expect(verified.status).toBe(stopped.status);
    expect(await shared.privateFolders()).toEqual([]);

    success(await shared.settings.patch({ downloadLimit: -1 }));
    success(await shared.torrent().repair.post());
    success(await shared.torrent().resume.post());
    await shared.connect();
    await waitFor(shared.detail, ({ status }) => status === "seeding", 30_000);
    const savePath = await shared.savePath();
    const intact = await Promise.all(
      Object.entries(pack).map(async ([name, bytes]) =>
        bytes.equals(await readFile(join(savePath, "Season", name))),
      ),
    );
    expect(intact).toEqual([true, true, true]);
    expect(await shared.facts()).toEqual(before);
    expect(partial.equals(await readFile(copy))).toBe(true);
  },
  90_000,
);

test.each([
  { action: "Verify", restarted: false },
  { action: "Verify", restarted: true },
  { action: "Repair", restarted: false },
  { action: "Repair", restarted: true },
] as const)(
  "a hard-linked file with only another date seeds again after $action, without a copy, after a restart: $restarted",
  async ({ action, restarted }) => {
    await using seed = await application();
    await using app = await application();
    const shared = await linkedPack(seed, app);
    const touch = () => utimes(join(shared.folder, "Episode 2.mkv"), new Date(0), new Date(0));
    await (restarted ? shared.restart(touch) : touch());
    const before = await shared.facts();
    await waitFor(shared.detail, ({ storageIssue }) => storageIssue !== null, 30_000);
    success(await (action === "Verify" ? shared.torrent().verify : shared.torrent().repair).post());
    success(await shared.torrent().resume.post());
    const checked = await waitFor(shared.detail, ({ status }) => status === "seeding", 30_000);
    expect(checked).toMatchObject({ error: null, progress: 1, storageIssue: null });
    expect(await shared.privateFolders()).toEqual([]);
    expect(await shared.facts()).toEqual(before);
  },
  60_000,
);
