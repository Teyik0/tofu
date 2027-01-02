import { expect, test } from "bun:test";
import { lstat, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { damageFile, ownedFiles } from "../helpers/storage";

const editFound = /modified or truncated|changed after its download/u;
const size = 262_144 + 5000;
const second = "Episode 2.mkv";
const episodes = { "Episode 1.mkv": Buffer.alloc(size, 5), [second]: Buffer.alloc(size, 6) };
const foreign = {
  larger: Buffer.alloc(size + 5000, 9),
  same: Buffer.alloc(size, 9),
  smaller: Buffer.alloc(size - 5000, 9),
};
const storageCheck = 12_000;

async function changeFile(path: string, change: string) {
  const [kind, place] = change.split(" ");
  if (kind === "deleted" || place === "newly") {
    await rm(path);
  }
  if (kind === "edited") {
    await damageFile(path, 1);
  } else if (kind === "redated") {
    const earlier = new Date(Date.now() - 60_000);
    await utimes(path, earlier, earlier);
  } else if (kind !== "deleted") {
    await writeFile(path, foreign[kind === "larger" || kind === "smaller" ? kind : "same"]);
  }
}

type Application = Awaited<ReturnType<typeof application>>;

async function untickedPack(seed: Application, app: Application, restarted: boolean) {
  const season = await seededSeason(seed, episodes);
  let server = await app.start();
  const torrent = () => server.client.torrents({ id: season.id });
  const detail = async () => success(await torrent().get());
  const settled = async () =>
    await waitFor(detail, ({ error, status }) => error !== null || status === "seeding", 30_000);
  const restart = async (meanwhile: () => Promise<unknown>) => {
    await server.stop();
    await meanwhile();
    server = await app.start();
    await season.connect(server.client);
    expect(await settled()).toMatchObject({ error: null, status: "seeding" });
  };
  success(await server.client.torrents.file.post({ file: season.file, paused: "false" }));
  await season.connect(server.client);
  expect(await settled()).toMatchObject({ error: null, status: "seeding" });
  await Bun.sleep(1000);
  await season.disconnect();
  if (restarted) {
    await restart(() => Promise.resolve());
  }
  success(await torrent().files({ index: "1" }).put({ priority: "skip" }));
  await Bun.sleep(storageCheck);
  return {
    connect: async () => await season.connect(server.client),
    detail,
    first: join(app.downloadPath, "Season", "Episode 1.mkv"),
    path: join(app.downloadPath, "Season", second),
    pause: async () => success(await torrent().pause.post()),
    resume: async () => success(await torrent().resume.post()),
    move: async () => {
      const downloadPath = join(app.directory, "Moved");
      success(
        await server.client
          .destinations({ id: "default" })
          .put({ downloadPath, moveFiles: true, name: "Moved" }),
      );
      return join(downloadPath, "Season", second);
    },
    moveAway: async () =>
      await rename(join(app.downloadPath, "Season", second), join(app.directory, "kept.mkv")),
    remove: async () => await torrent().delete({ deleteFiles: true }),
    repair: async () => await torrent().repair.post(),
    restart,
    settled,
    tick: async () => await torrent().files({ index: "1" }).put({ priority: "normal" }),
    verify: async () => await torrent().verify.post(),
  };
}

const states = [false, true].flatMap((restarted) =>
  [false, true].map((closed) => ({
    closed,
    restarted,
    when: `${closed ? "while Tofu is closed" : "while Tofu runs"}${restarted ? ", after a restart" : ""}`,
  })),
);

async function bytesOf(path: string) {
  return Buffer.from(await Bun.file(path).bytes());
}

const refusals = [
  ...states.flatMap((state) => [
    { ...state, change: "edited" },
    { ...state, change: "same newly" },
  ]),
  ...["same over", "smaller over", "larger over", "smaller newly", "larger newly"].flatMap(
    (change) => states.filter(({ restarted }) => !restarted).map((state) => ({ ...state, change })),
  ),
];

test.each(refusals)(
  "an unticked file that is changed ($change) $when stays as it is until it is moved away",
  async ({ change, closed, restarted }) => {
    await using seed = await application();
    await using app = await application();
    const pack = await untickedPack(seed, app, restarted);
    const changed = async () => await changeFile(pack.path, change);
    await (closed ? pack.restart(changed) : changed());
    const before = await bytesOf(pack.path);
    const kept = async () => before.equals(await bytesOf(pack.path));
    expect((await pack.tick()).status).toBe(409);
    const again = await pack.tick();
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.error?.value)).toContain(
      change.endsWith("newly")
        ? "Tofu did not create the file"
        : "changed while it was not selected",
    );
    await Bun.sleep(storageCheck);
    expect(await pack.detail()).toMatchObject({ error: null, status: "seeding" });
    const removed = await pack.remove();
    expect(removed.status).toBe(409);
    expect(JSON.stringify(removed.error?.value)).toContain("changed since this torrent used it");
    expect(await kept()).toBe(true);
    expect((await pack.detail()).status).toBe("seeding");
    await pack.moveAway();
    success(await pack.tick());
    await pack.connect();
    await waitFor(pack.detail, ({ progress, status }) => progress === 1 && status === "seeding");
    expect(episodes[second]?.equals(await bytesOf(pack.path))).toBe(true);
    expect(episodes["Episode 1.mkv"].equals(await bytesOf(pack.first))).toBe(true);
  },
  120_000,
);

test.each(states)(
  "an unticked file that did not change $when is used again when it is ticked",
  async ({ closed, restarted }) => {
    await using seed = await application();
    await using app = await application();
    const pack = await untickedPack(seed, app, restarted);
    if (closed) {
      await pack.restart(() => Promise.resolve());
    }
    success(await pack.tick());
    await Bun.sleep(storageCheck);
    expect(await pack.detail()).toMatchObject({ error: null, progress: 1, status: "seeding" });
    expect(episodes[second]?.equals(await bytesOf(pack.path))).toBe(true);
  },
  90_000,
);

test("an unticked file deleted while Tofu is closed is downloaded again when it is ticked", async () => {
  await using seed = await application();
  await using app = await application();
  const pack = await untickedPack(seed, app, true);
  await pack.restart(async () => await changeFile(pack.path, "deleted"));
  success(await pack.tick());
  await pack.connect();
  await waitFor(pack.detail, ({ progress, status }) => progress === 1 && status === "seeding");
  expect(episodes[second]?.equals(await bytesOf(pack.path))).toBe(true);
}, 90_000);

test.each(["verify", "repair"] as const)(
  "%s does not touch an edited unticked file, and it is still refused and kept",
  async (check) => {
    await using seed = await application();
    await using app = await application();
    const pack = await untickedPack(seed, app, true);
    await changeFile(pack.path, "edited");
    const before = await bytesOf(pack.path);
    success(await pack[check]());
    expect((await pack.tick()).status).toBe(409);
    expect((await pack.remove()).status).toBe(409);
    expect(before.equals(await bytesOf(pack.path))).toBe(true);
  },
  90_000,
);

test.each(["verify", "repair"] as const)(
  "%s names a longer unticked file and works again once it is moved away",
  async (check) => {
    await using seed = await application();
    await using app = await application();
    const pack = await untickedPack(seed, app, true);
    await changeFile(pack.path, "larger over");
    const before = await bytesOf(pack.path);
    const refused = await pack[check]();
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.error?.value)).toContain(`${second} is longer than this torrent`);
    expect(before.equals(await bytesOf(pack.path))).toBe(true);
    await pack.moveAway();
    success(await pack[check]());
    expect(await pack.detail()).toMatchObject({ storageIssue: null });
  },
  90_000,
);

test("an unticked file whose date alone changed can be ticked after Verify", async () => {
  await using seed = await application();
  await using app = await application();
  const pack = await untickedPack(seed, app, true);
  await changeFile(pack.path, "redated");
  expect((await pack.tick()).status).toBe(409);
  success(await pack.verify());
  success(await pack.tick());
  await Bun.sleep(storageCheck);
  expect(await pack.detail()).toMatchObject({ error: null, progress: 1 });
  expect(episodes[second]?.equals(await bytesOf(pack.path))).toBe(true);
}, 90_000);

test.each(["edited", "redated", "unchanged"])(
  "an unticked file that is %s keeps its record when its torrent moves",
  async (change) => {
    await using seed = await application();
    await using app = await application();
    const pack = await untickedPack(seed, app, true);
    if (change !== "unchanged") {
      await changeFile(pack.path, change);
    }
    const before = await bytesOf(pack.path);
    const moved = await pack.move();
    expect((await pack.tick()).status).toBe(change === "unchanged" ? 200 : 409);
    expect(before.equals(await bytesOf(moved))).toBe(true);
  },
  90_000,
);

test("an unticked file moved away while the torrent is paused is downloaded again when it is ticked", async () => {
  await using seed = await application();
  await using app = await application();
  const pack = await untickedPack(seed, app, true);
  await pack.pause();
  await pack.moveAway();
  success(await pack.tick());
  await pack.resume();
  await pack.connect();
  await waitFor(pack.detail, ({ progress, status }) => progress === 1 && status === "seeding");
  expect(episodes[second]?.equals(await bytesOf(pack.path))).toBe(true);
  expect(episodes["Episode 1.mkv"].equals(await bytesOf(pack.first))).toBe(true);
}, 90_000);

const downloadPiece = 16_384;
const downloadBytes = {
  "1.mkv": Buffer.alloc(downloadPiece, 1),
  "2.mkv": Buffer.alloc(downloadPiece, 2),
  "3.mkv": Buffer.alloc(8 * downloadPiece, 3),
};

function storedRecords(directory: string, id: string) {
  return JSON.parse(ownedFiles(directory, id)?.files ?? "[]") as {
    complete?: boolean;
    path: string;
    verified?: boolean;
  }[];
}

async function fileSize(path: string) {
  try {
    return (await lstat(path)).size;
  } catch {
    return 0;
  }
}

async function packAtSecondFile(app: Application, source: Awaited<ReturnType<typeof peer>>) {
  const server = await app.start();
  const torrent = server.client.torrents({ id: source.id });
  success(await server.client.settings.patch({ downloadLimit: 8 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await torrent.get()),
    ({ files }) => (files[0]?.progress ?? 0) === 1,
    30_000,
  );
  success(await server.client.settings.patch({ downloadLimit: 1 }));
  await waitFor(
    () => storedRecords(app.directory, source.id),
    (files) => files.some((file) => file.path === "Season/1.mkv" && file.complete === true),
    30_000,
  );
  success(await server.client.settings.patch({ downloadLimit: 4 * 1024 }));
  await waitFor(
    async () => success(await torrent.get()),
    ({ files }) => (files[1]?.progress ?? 0) === 1,
    30_000,
  );
  const path = join(app.downloadPath, "Season", "2.mkv");
  await waitFor(
    () => fileSize(path),
    (length) => length === downloadPiece,
  );
  return { path, server };
}

test.each([
  { edited: true, killed: false, moved: true },
  { edited: true, killed: true, moved: true },
  { edited: true, killed: false, moved: false },
  { edited: true, killed: true, moved: false },
  { edited: false, killed: false, moved: true },
  { edited: false, killed: false, moved: false },
])(
  "only original bytes are marked when a finished file is unticked and ticked in a downloading pack (edited: $edited, moved in between: $moved, killed: $killed)",
  async ({ edited, killed, moved }) => {
    await using source = await peer(undefined, "Season", { files: { ...downloadBytes } });
    await using app = await application();
    let { server, path } = await packAtSecondFile(app, source);
    const torrent = () => server.client.torrents({ id: source.id });
    const parts = join(app.downloadPath, "Season", `.zigtorrent-${source.id}.parts`);
    if (edited) {
      await damageFile(path, 1);
    }
    success(await torrent().files({ index: "1" }).put({ priority: "skip" }));
    if (moved) {
      await waitFor(
        async () => ({
          held: await fileSize(parts),
          progress: success(await torrent().get()).files[1]?.progress,
        }),
        ({ held, progress }) => held >= downloadPiece || progress === 0,
        30_000,
      );
    }
    success(await torrent().files({ index: "1" }).put({ priority: "normal" }));
    expect(success(await torrent().get()).files[1]?.priority).toBe("normal");
    if (killed) {
      await server.kill();
      server = await app.start();
    }
    success(await server.client.settings.patch({ downloadLimit: -1 }));
    const finished = await waitFor(
      async () => success(await torrent().get()),
      ({ error, status }) => error !== null || status === "seeding",
      60_000,
    );
    if (killed && finished.error !== null) {
      expect(finished.status).toBe("error");
      expect(finished.error).toMatch(editFound);
      const kept = storedRecords(app.directory, source.id);
      expect(kept.find((file) => file.path === "Season/2.mkv")?.verified).not.toBe(true);
      return;
    }
    expect(finished).toMatchObject({ error: null, status: "seeding", storageIssue: null });
    const records = await waitFor(
      () => storedRecords(app.directory, source.id),
      (stored) =>
        stored.length === 3 &&
        stored.every((file) => file.complete === true) &&
        stored.some((file) => file.path === "Season/2.mkv"),
      30_000,
    );
    const secondRecord = records.find((file) => file.path === "Season/2.mkv");
    const original = downloadBytes["2.mkv"].equals(await bytesOf(path));
    if (!edited) {
      expect({ original, verified: secondRecord?.verified }).toEqual({
        original: true,
        verified: true,
      });
    }
    if (!original) {
      expect(secondRecord?.verified).not.toBe(true);
    }
    await server.stop();
    server = await app.start();
    await waitFor(
      async () => await torrent().peers.post({ peer: source.address }),
      ({ status }) => status !== 409,
      30_000,
    );
    const restarted = await waitFor(
      async () => success(await torrent().get()),
      ({ error, status }) => error !== null || status === "seeding",
      60_000,
    );
    if (edited && restarted.error !== null) {
      expect(restarted.status).not.toBe("seeding");
    } else {
      expect(restarted).toMatchObject({ error: null, status: "seeding", storageIssue: null });
      expect(downloadBytes["2.mkv"].equals(await bytesOf(path))).toBe(true);
    }
  },
  150_000,
);

test.skipIf(process.platform === "win32")(
  "a file that was away when its last piece arrived gets no mark for the file put in its place",
  async () => {
    const bytes = Buffer.alloc(4 * downloadPiece, 2);
    await using source = await peer(undefined, "Season", {
      files: { "1.mkv": downloadBytes["1.mkv"], "2.mkv": bytes, "3.mkv": downloadBytes["3.mkv"] },
    });
    await using app = await application();
    const server = await app.start();
    const torrent = server.client.torrents({ id: source.id });
    const progress = async () => success(await torrent.get()).files[1]?.progress ?? 0;
    success(await server.client.settings.patch({ downloadLimit: 8 * 1024 }));
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    await waitFor(
      () => storedRecords(app.directory, source.id),
      (files) => files.some((file) => file.path === "Season/1.mkv" && file.complete === true),
      30_000,
    );
    success(await server.client.settings.patch({ downloadLimit: 16 * 1024 }));
    await waitFor(progress, (value) => value >= 0.5, 30_000);
    const path = join(app.downloadPath, "Season", "2.mkv");
    await rename(path, join(app.downloadPath, "Elsewhere.mkv"));
    await waitFor(progress, (value) => value === 1, 30_000);
    await Bun.sleep(500);
    await writeFile(path, Buffer.alloc(bytes.length, 9));
    success(await server.client.settings.patch({ downloadLimit: -1 }));
    const records = await waitFor(
      () => storedRecords(app.directory, source.id),
      (files) => files.length === 3 && files.every(({ complete }) => complete === true),
      30_000,
    );
    expect(records.map(({ path: name, verified }) => [name, verified === true])).toEqual([
      ["Season/1.mkv", true],
      ["Season/2.mkv", false],
      ["Season/3.mkv", true],
    ]);
  },
  90_000,
);

test("a small unticked file that arrives with its neighbours keeps its mark when it is ticked", async () => {
  const files = {
    "1.mkv": Buffer.alloc(downloadPiece + 5000, 1),
    "2.mkv": Buffer.alloc(100, 2),
    "3.mkv": Buffer.alloc(8 * downloadPiece, 3),
  };
  await using seed = await application();
  const source = await seededSeason(seed, files);
  await using app = await application();
  let server = await app.start();
  const torrent = () => server.client.torrents({ id: source.id });
  const detail = async () => success(await torrent().get());
  success(await server.client.settings.patch({ downloadLimit: 8 * 1024 }));
  success(await server.client.torrents.file.post({ file: source.file, paused: "true" }));
  success(await torrent().files({ index: "1" }).put({ priority: "skip" }));
  success(await torrent().resume.post());
  await source.connect(server.client);
  await waitFor(detail, (value) => value.files[1]?.progress === 1, 30_000);
  success(await torrent().files({ index: "1" }).put({ priority: "normal" }));
  success(await server.client.settings.patch({ downloadLimit: -1 }));
  await waitFor(detail, ({ status }) => status === "seeding", 30_000);
  const records = await waitFor(
    () => storedRecords(app.directory, source.id),
    (stored) => stored.length === 3 && stored.every(({ complete }) => complete === true),
    30_000,
  );
  expect(records.map(({ verified }) => verified)).toEqual([true, true, true]);
  await server.stop();
  server = await app.start();
  await waitFor(detail, ({ status }) => status === "seeding", 30_000);
  expect(files["2.mkv"].equals(await bytesOf(join(app.downloadPath, "Season", "2.mkv")))).toBe(
    true,
  );
}, 90_000);
