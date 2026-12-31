import { expect, test } from "bun:test";
import { rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { damageFile } from "../helpers/storage";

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
