import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { damageFile } from "../helpers/storage";

const size = 262_144;
const second = "Episode 2.mkv";
const episodes = { "Episode 1.mkv": Buffer.alloc(size, 5), [second]: Buffer.alloc(size, 6) };
const foreign = Buffer.alloc(size, 9);
const storageCheck = 12_000;

const changes = {
  deleted: async (path: string) => await rm(path),
  edited: async (path: string) => await damageFile(path, 1),
  replaced: async (path: string) => {
    await rm(path);
    await Bun.write(path, foreign);
  },
  unchanged: () => Promise.resolve(),
};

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
    path: join(app.downloadPath, "Season", second),
    remove: async () => await torrent().delete({ deleteFiles: true }),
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

test.each(
  states.flatMap((state) => [
    { ...state, change: "edited" as const, reason: "changed while it was not selected" },
    { ...state, change: "replaced" as const, reason: "Tofu did not create the file" },
  ]),
)(
  "an unticked file that is $change $when is refused when it is ticked, and stays as it is",
  async ({ change, closed, reason, restarted }) => {
    await using seed = await application();
    await using app = await application();
    const pack = await untickedPack(seed, app, restarted);
    const changed = () => changes[change](pack.path);
    await (closed ? pack.restart(changed) : changed());
    const before = await bytesOf(pack.path);
    const ticked = await pack.tick();
    expect(ticked.status).toBe(409);
    expect(JSON.stringify(ticked.error?.value)).toContain(reason);
    await Bun.sleep(storageCheck);
    expect(await pack.detail()).toMatchObject({ error: null, status: "seeding" });
    expect(before.equals(await bytesOf(pack.path))).toBe(true);
  },
  90_000,
);

test.each(states)(
  "an unticked file that did not change $when is used again when it is ticked",
  async ({ closed, restarted }) => {
    await using seed = await application();
    await using app = await application();
    const pack = await untickedPack(seed, app, restarted);
    if (closed) {
      await pack.restart(changes.unchanged);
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
  await pack.restart(() => changes.deleted(pack.path));
  success(await pack.tick());
  await pack.connect();
  await waitFor(pack.detail, ({ progress, status }) => progress === 1 && status === "seeding");
  expect(episodes[second]?.equals(await bytesOf(pack.path))).toBe(true);
}, 90_000);

test("an edited unticked file is downloaded again after Verify", async () => {
  await using seed = await application();
  await using app = await application();
  const pack = await untickedPack(seed, app, true);
  await changes.edited(pack.path);
  expect((await pack.tick()).status).toBe(409);
  success(await pack.verify());
  success(await pack.tick());
  await pack.connect();
  await waitFor(pack.detail, ({ progress, status }) => progress === 1 && status === "seeding");
  expect(episodes[second]?.equals(await bytesOf(pack.path))).toBe(true);
}, 90_000);

test("a file put in the place of an unticked one is still refused after Verify", async () => {
  await using seed = await application();
  await using app = await application();
  const pack = await untickedPack(seed, app, true);
  await changes.replaced(pack.path);
  success(await pack.verify());
  expect((await pack.tick()).status).toBe(409);
  expect(foreign.equals(await bytesOf(pack.path))).toBe(true);
}, 90_000);

test("an unticked file edited again after Verify is refused when it is ticked", async () => {
  await using seed = await application();
  await using app = await application();
  const pack = await untickedPack(seed, app, true);
  await changes.edited(pack.path);
  success(await pack.verify());
  await Bun.sleep(50);
  await changes.edited(pack.path);
  const before = await bytesOf(pack.path);
  expect((await pack.tick()).status).toBe(409);
  expect(before.equals(await bytesOf(pack.path))).toBe(true);
}, 90_000);

test.each(["edited", "replaced"] as const)(
  "an unticked file that is %s is kept after Verify when the torrent is removed with its data",
  async (change) => {
    await using seed = await application();
    await using app = await application();
    const pack = await untickedPack(seed, app, true);
    await changes[change](pack.path);
    success(await pack.verify());
    const before = await bytesOf(pack.path);
    await pack.remove();
    expect(before.equals(await bytesOf(pack.path))).toBe(true);
  },
  90_000,
);
