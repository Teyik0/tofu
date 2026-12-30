import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { damageFile } from "../helpers/storage";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];
type Source = Awaited<ReturnType<typeof peer>>;

const length = 65_536;
const entry = "tests/helpers/servers/share-dates-server.ts";

async function seeds(client: Client, { id }: Source) {
  await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ status }) => status === "seeding",
  );
}

async function finishes(client: Client, source: Source) {
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await seeds(client, source);
}

async function answersIn(limit: number, answers: () => Promise<unknown>) {
  const startedAt = Date.now();
  await answers();
  expect(Date.now() - startedAt).toBeLessThan(limit);
}

test("Pause and Resume do not wait for the last flush, which never vouches for later bytes", async () => {
  await using changed = await peer(length, "Changed.mkv");
  await using kept = await peer(length, "Kept.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  await finishes(client, kept);
  await finishes(client, changed);
  await answersIn(4000, async () => {
    success(await client.torrents({ id: changed.id }).pause.post());
    success(await client.torrents({ id: kept.id }).pause.post());
    success(await client.torrents({ id: kept.id }).resume.post());
  });
  await damageFile(join(app.downloadPath, changed.filename), 1);
  await seeds(client, kept);
  await Bun.sleep(7000);
  success(await client.torrents({ id: changed.id }).resume.post());
  const checked = await waitFor(
    async () => success(await client.torrents({ id: changed.id }).get()),
    ({ error }) => error !== null,
  );
  expect(checked.status).not.toBe("seeding");
  await seeds(client, kept);
}, 60_000);

test("a move waits for the last flush and leaves out a torrent removed meanwhile", async () => {
  await using source = await peer(length, "Film.mkv");
  await using removed = await peer(length, "Removed.mkv");
  await using app = await application({ entry });
  const { client } = await app.start();
  await finishes(client, removed);
  await finishes(client, source);
  const startedAt = Date.now();
  const downloadPath = join(app.directory, "moved");
  const moving = Promise.all([
    client.destinations({ id: "default" }).put({ downloadPath, moveFiles: true, name: "Moved" }),
  ]);
  await Bun.sleep(500);
  success(await client.torrents({ id: removed.id }).delete({ deleteFiles: false }));
  const [moved] = await moving;
  success(moved);
  expect(Date.now() - startedAt).toBeGreaterThan(3000);
  await seeds(client, source);
  const bytes = await Bun.file(join(downloadPath, source.filename)).bytes();
  expect(source.bytes.equals(bytes)).toBe(true);
  expect(existsSync(join(app.downloadPath, source.filename))).toBe(false);
  expect(existsSync(join(downloadPath, removed.filename))).toBe(false);
  expect(existsSync(join(app.downloadPath, removed.filename))).toBe(true);
}, 60_000);

test("a flush that never ends blocks neither Pause, Remove with data nor quitting", async () => {
  await using removed = await peer(length, "Stuck 1.mkv");
  await using kept = await peer(length, "Stuck 2.mkv");
  await using app = await application({ entry });
  const { client, stop } = await app.start();
  await finishes(client, removed);
  await finishes(client, kept);
  const moving = Promise.allSettled([
    client.destinations({ id: "default" }).put({
      downloadPath: join(app.directory, "moved"),
      moveFiles: true,
      name: "Moved",
    }),
  ]);
  await Bun.sleep(500);
  await answersIn(4000, async () => {
    success(await client.torrents({ id: kept.id }).pause.post());
    success(await client.torrents({ id: removed.id }).delete({ deleteFiles: true }));
  });
  expect(existsSync(join(app.downloadPath, removed.filename))).toBe(false);
  expect(existsSync(join(app.downloadPath, kept.filename))).toBe(true);
  await stop();
  await moving;
}, 60_000);
