import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { chmod, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { forgetPlacement, savedPlacement } from "../helpers/storage";
import { webhookReceiver } from "../helpers/webhook-receiver";

const episodes = [24, 2, 512].map((kib, index) => ({
  bytes: Buffer.alloc(kib * 1024, 65 + index),
  name: `Episode ${index + 1}.mkv`,
}));

type Priority = "normal" | "skip";
type Application = Awaited<ReturnType<typeof application>>;

async function pausedSeason(
  seed: Application,
  { entry, finished = false }: { entry?: string; finished?: boolean } = {},
) {
  const season = await seededSeason(
    seed,
    Object.fromEntries(episodes.map(({ bytes, name }) => [name, bytes])),
  );
  const app = await application(entry ? { entry } : {});
  let server = await app.start();
  const torrent = () => server.client.torrents({ id: season.id });
  const detail = async () => success(await torrent().get());
  const prioritize = async (index: number, priority: Priority) =>
    success(
      await torrent()
        .files({ index: String(index) })
        .put({ priority }),
    );
  const reach = async (...wanted: string[]) =>
    await waitFor(detail, ({ status }) => wanted.includes(status));
  const path = (index: number) => join(app.downloadPath, "Season", `Episode ${index + 1}.mkv`);
  const limit = async (downloadLimit: number) =>
    success(await server.client.settings.patch({ downloadLimit }));
  const pause = async () => {
    success(await torrent().pause.post());
    return await reach("paused");
  };

  success(await server.client.torrents.file.post({ file: season.file, paused: "true" }));
  await prioritize(1, "skip");
  await prioritize(2, "skip");
  success(await torrent().resume.post());
  await season.connect(server.client);
  await reach("seeding");
  if (!finished) {
    await limit(1024);
  }
  await prioritize(2, "normal");
  await waitFor(
    detail,
    ({ files }) => (files[2]?.downloaded ?? 0) >= (finished ? 524_288 : 16_384),
  );
  await season.disconnect();
  await pause();
  return {
    client: () => server.client,
    connect: async () => await season.connect(server.client),
    detail,
    directory: app.directory,
    disconnect: season.disconnect,
    exact: (index: number) =>
      existsSync(path(index)) &&
      readFileSync(path(index)).equals(episodes[index]?.bytes ?? Buffer.of()),
    folder: app.downloadPath,
    id: season.id,
    limit,
    path,
    pause,
    prioritize,
    reach,
    start: async () => {
      server = await app.start();
    },
    stop: async () => await server.stop(),
    torrent,
    [Symbol.asyncDispose]: app[Symbol.asyncDispose].bind(app),
  };
}

const amounts = ({
  files,
  received,
}: {
  files: { downloaded: number | null }[];
  received: number;
}) => ({
  files: files.map(({ downloaded }) => downloaded),
  received,
});

const settling = 2500;

test.each([
  { change: [0, "skip"], finished: false, restart: false, status: "idle" },
  { change: [0, "skip"], finished: false, restart: true, status: "idle" },
  { change: [1, "normal"], finished: false, restart: false, status: "idle" },
  { change: [1, "normal"], finished: true, restart: false, status: "seeding" },
  { change: [0, "skip"], finished: true, restart: false, status: "seeding" },
] as const)(
  "a paused torrent keeps every verified byte: $change, finished: $finished, restart: $restart",
  async ({ change: [index, priority], finished, restart, status }) => {
    await using seed = await application();
    await using season = await pausedSeason(seed, { finished });
    const before = await season.detail();
    await season.prioritize(index, priority);
    if (restart) {
      await season.stop();
      await season.start();
    }
    success(await season.torrent().resume.post());
    await Bun.sleep(settling);
    const after = await season.detail();
    expect(after).toMatchObject({ error: null, status, storageIssue: null });
    expect(amounts(after)).toEqual(amounts(before));
    expect(season.exact(0)).toBe(true);
    expect(season.exact(1)).toBe(priority === "normal");

    await season.pause();
    success(await season.torrent().verify.post());
    success(await season.torrent().resume.post());
    await season.limit(0);
    await season.connect();
    const complete = await season.reach("seeding", "error");
    expect(complete).toMatchObject({ error: null, status: "seeding" });
    expect(season.exact(2)).toBe(true);
    expect(complete.received).toBe(before.received + 524_288 - (before.files[2]?.downloaded ?? 0));
  },
  90_000,
);

test("a finished file unticked, then ticked while paused, passes the next storage checks", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed);
  const before = await season.detail();
  success(await season.torrent().resume.post());
  await season.reach("idle");
  await season.prioritize(0, "skip");
  await waitFor(
    () => savedPlacement(season.directory, season.id),
    (placed) => placed?.[0] === false,
  );
  await season.pause();
  await season.prioritize(0, "normal");
  for (const round of ["first", "second"]) {
    // biome-ignore lint/performance/noAwaitInLoops: The second resume checks what the first one wrote.
    success(await season.torrent().resume.post());
    await Bun.sleep(settling);
    const after = await season.detail();
    expect(after, round).toMatchObject({ error: null, status: "idle", storageIssue: null });
    expect(amounts(after), round).toEqual(amounts(before));
    await season.pause();
  }
  expect(season.exact(0)).toBe(true);
}, 90_000);

test("a file unticked while paused gets no new data, even from a fast source", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed);
  const before = await season.detail();
  const written = readFileSync(season.path(2));
  await season.prioritize(2, "skip");
  await season.limit(0);
  success(await season.torrent().resume.post());
  await season.connect();
  await season.reach("seeding");
  await Bun.sleep(settling);
  expect(amounts(await season.detail())).toEqual(amounts(before));
  expect(readFileSync(season.path(2)).equals(written)).toBe(true);
}, 90_000);

test("a file ticked in a torrent with none ticked finishes once, after its last byte", async () => {
  await using receiver = webhookReceiver();
  await using seed = await application();
  const season = await seededSeason(
    seed,
    Object.fromEntries(episodes.map(({ bytes, name }) => [name, bytes])),
  );
  await using app = await application();
  const { client } = await app.start();
  const torrent = client.torrents({ id: season.id });
  const detail = async () => success(await torrent.get());
  success(await client["completion-webhook"].put({ url: receiver.url }));
  success(await client.torrents.file.post({ file: season.file, paused: "true" }));
  for (const index of ["0", "1", "2"]) {
    // biome-ignore lint/performance/noAwaitInLoops: One priority at a time, as a person ticks files.
    success(await torrent.files({ index }).put({ priority: "skip" }));
  }
  success(await torrent.resume.post());
  await waitFor(
    () => savedPlacement(app.directory, season.id),
    (placed) => placed !== null,
  );
  success(await torrent.pause.post());
  expect(savedPlacement(app.directory, season.id)).toEqual([false, false, false]);
  success(await torrent.files({ index: "0" }).put({ priority: "normal" }));
  await season.disconnect();
  const { completedAt } = await detail();
  success(await torrent.resume.post());
  await Bun.sleep(settling);
  expect(await detail()).toMatchObject({ completedAt, error: null, status: "idle" });
  expect(receiver.state.deliveries).toHaveLength(0);

  await season.connect(client);
  await waitFor(detail, ({ status }) => status === "seeding");
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count > 0,
  );
  success(await torrent.pause.post());
  success(await torrent.files({ index: "1" }).put({ priority: "normal" }));
  success(await torrent.resume.post());
  await waitFor(detail, ({ status }) => status === "seeding");
  await Bun.sleep(settling);
  expect(receiver.state.deliveries).toHaveLength(1);
}, 90_000);

test("a file someone else put at the path of a file ticked while paused is left alone", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed);
  await season.prioritize(1, "normal");
  await Bun.write(season.path(1), "mine");
  const { error } = await season.torrent().resume.post();
  expect(error?.value).toMatchObject({
    detail: expect.stringContaining("Episode 2.mkv"),
    status: 409,
  });
  await Bun.sleep(settling);
  expect(await Bun.file(season.path(1)).text()).toBe("mine");
  await rm(season.path(1));
  success(await season.torrent().resume.post());
  await waitFor(
    () => season.exact(1),
    (exact) => exact,
  );
  expect(await season.detail()).toMatchObject({ error: null, storageIssue: null });
}, 90_000);

test("a paused torrent whose folder was away keeps the files ticked and unticked meanwhile", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed);
  const before = await season.detail();
  await season.prioritize(1, "normal");
  await season.prioritize(0, "skip");
  const away = `${season.folder}-away`;
  await rename(season.folder, away);
  expect((await season.torrent().resume.post()).error?.status).toBe(409);
  expect(existsSync(season.folder)).toBe(false);
  await rename(away, season.folder);
  success(await season.torrent().repair.post());
  success(await season.torrent().resume.post());
  await Bun.sleep(settling);
  const after = await season.detail();
  expect(after).toMatchObject({ error: null, storageIssue: null });
  expect(amounts(after)).toEqual(amounts(before));
  expect([0, 1].map(season.exact)).toEqual([true, true]);
}, 90_000);

test("a torrent moved while paused keeps the files ticked and unticked meanwhile", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed);
  const before = await season.detail();
  await season.prioritize(1, "normal");
  await season.prioritize(0, "skip");
  const archive = join(season.directory, "archive");
  success(
    await season
      .client()
      .destinations({ id: "default" })
      .put({ downloadPath: archive, moveFiles: true, name: "Downloads" }),
  );
  await waitFor(
    () => existsSync(join(archive, "Season", "Episode 3.mkv")),
    (moved) => moved,
  );
  success(await season.torrent().resume.post());
  await Bun.sleep(settling);
  const after = await season.detail();
  expect(after).toMatchObject({ error: null, storageIssue: null });
  expect(amounts(after)).toEqual(amounts(before));
  expect(await Bun.file(join(archive, "Season", "Episode 2.mkv")).bytes()).toEqual(
    new Uint8Array(episodes[1]?.bytes ?? []),
  );
}, 90_000);

test("verifying a paused torrent with a missing file still finds the others", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed);
  const before = await season.detail();
  await season.prioritize(1, "normal");
  await rm(season.path(2));
  await season.torrent().verify.post();
  success(await season.torrent().repair.post());
  success(await season.torrent().resume.post());
  await Bun.sleep(settling);
  expect(await season.detail()).toMatchObject({ error: null, storageIssue: null });
  await season.limit(0);
  await season.connect();
  const after = await season.reach("seeding");
  expect([0, 1, 2].map(season.exact)).toEqual([true, true, true]);
  expect(after.received - before.received).toBeLessThanOrEqual(524_288 + 16_384);
}, 90_000);

test("a pause in the middle of a change saves only what is applied", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed);
  const before = await season.detail();
  let ticked = false;
  for (const delay of [0, 0, 5, 10, 25, 50]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each round starts from the state the last one left.
    success(await season.torrent().resume.post());
    await season.reach("idle", "error");
    ticked = !ticked;
    await season.prioritize(1, ticked ? "normal" : "skip");
    await season.prioritize(0, ticked ? "skip" : "normal");
    await Bun.sleep(delay);
    await season.pause();
  }
  success(await season.torrent().resume.post());
  await Bun.sleep(settling);
  const after = await season.detail();
  expect(after).toMatchObject({ error: null, storageIssue: null });
  expect(amounts(after)).toEqual(amounts(before));
}, 90_000);

test("a torrent paused by an earlier version resumes as it did there", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed);
  await season.stop();
  forgetPlacement(season.directory, season.id);
  await season.start();
  success(await season.torrent().resume.post());
  await season.reach("idle");
  await waitFor(
    () => savedPlacement(season.directory, season.id),
    (placed) => placed !== null,
  );
  await season.stop();
  expect(savedPlacement(season.directory, season.id)).toEqual([true, false, true]);

  forgetPlacement(season.directory, season.id);
  await season.start();
  await season.pause();
  await season.prioritize(1, "normal");
  await season.stop();
  forgetPlacement(season.directory, season.id);
  await season.start();
  success(await season.torrent().resume.post());
  expect(await season.reach("error")).toMatchObject({ storageIssue: { kind: "modified-files" } });
  success(await season.torrent().repair.post());
  success(await season.torrent().resume.post());
  await season.limit(0);
  await season.connect();
  expect(await season.reach("seeding")).toMatchObject({ error: null });
}, 90_000);

async function stopsUntil(
  season: Awaited<ReturnType<typeof pausedSeason>>,
  cause: { begin: () => Promise<unknown>; end: () => Promise<unknown> },
) {
  const before = await season.detail();
  await season.prioritize(1, "normal");
  await cause.begin();
  success(await season.torrent().resume.post());
  const stopped = await season.reach("error");
  await cause.end();
  if (stopped.storageIssue) {
    success(await season.torrent().repair.post());
  }
  success(await season.torrent().resume.post());
  await Bun.sleep(settling);
  const after = await season.detail();
  expect(after).toMatchObject({ error: null, status: "idle", storageIssue: null });
  expect(amounts(after)).toEqual(amounts(before));
  expect(season.exact(1)).toBe(true);
  await season.limit(0);
  await season.connect();
  expect(await season.reach("seeding", "error")).toMatchObject({ error: null });
  return stopped;
}

test.skipIf(process.platform === "win32")(
  "a file ticked while paused in a folder that is read-only stops the torrent, until Repair",
  async () => {
    await using seed = await application();
    await using season = await pausedSeason(seed);
    const folder = dirname(season.path(1));
    const stopped = await stopsUntil(season, {
      begin: async () => await chmod(folder, 0o555),
      end: async () => await chmod(folder, 0o755),
    });
    expect(stopped.storageIssue).toMatchObject({ kind: "permission-denied" });
  },
  90_000,
);

test.each(["set_file_priorities", "file_policy", "set_upload_mode"])(
  "a torrent never waits in silence when the engine refuses %s",
  async (call) => {
    await using seed = await application();
    await using season = await pausedSeason(seed, {
      entry: "tests/helpers/servers/held-selection-server.ts",
    });
    const refused = join(season.directory, "state", `refused-${call}`);
    const stopped = await stopsUntil(season, {
      begin: async () => await Bun.write(refused, ""),
      end: async () => {
        await rm(refused);
        if (call === "file_policy") {
          const { error } = await season.torrent().resume.post();
          expect(error?.value).toMatchObject({
            detail: expect.stringContaining("Verify the torrent to use this file"),
            status: 409,
          });
          expect(season.exact(1)).toBe(true);
          success(await season.torrent().verify.post());
        }
      },
    });
    expect(stopped).toMatchObject({
      error: expect.stringContaining(`${call} refused`),
      storageIssue: null,
    });
  },
  90_000,
);

test.each(["before", "after"])(
  "a file someone else put there %s the engine refused to place it is left alone",
  async (moment) => {
    await using seed = await application();
    await using season = await pausedSeason(seed, {
      entry: "tests/helpers/servers/held-selection-server.ts",
    });
    const refused = join(season.directory, "state", "refused-set_file_priorities");
    await season.prioritize(1, "normal");
    await Bun.write(refused, moment === "before" ? season.path(1) : "");
    success(await season.torrent().resume.post());
    await season.reach("error");
    if (moment === "after") {
      await Bun.write(season.path(1), "mine");
    }
    expect(await Bun.file(season.path(1)).text()).toBe("mine");
    await rm(refused);
    const { error } = await season.torrent().resume.post();
    await Bun.sleep(settling);
    expect(await Bun.file(season.path(1)).text()).toBe("mine");
    expect(error?.value).toMatchObject({
      detail: expect.stringContaining("Tofu did not create the file"),
      status: 409,
    });
    await rm(season.path(1));
    success(await season.torrent().resume.post());
    await waitFor(
      () => season.exact(1),
      (exact) => exact,
    );
    expect(await season.detail()).toMatchObject({ error: null, storageIssue: null });
  },
  90_000,
);

test("a file unticked while it was being placed can be ticked again later", async () => {
  await using seed = await application();
  await using season = await pausedSeason(seed, {
    entry: "tests/helpers/servers/held-selection-server.ts",
  });
  const held = join(season.directory, "state", "held-selection");
  await season.prioritize(1, "normal");
  await Bun.write(held, "");
  success(await season.torrent().resume.post());
  await waitFor(
    () => existsSync(season.path(1)),
    (created) => created,
  );
  await season.prioritize(1, "skip");
  await rm(held);
  await season.pause();
  await season.prioritize(1, "normal");
  success(await season.torrent().resume.post());
  await waitFor(
    () => season.exact(1),
    (exact) => exact,
  );
  expect(await season.detail()).toMatchObject({ error: null, storageIssue: null });
}, 90_000);
