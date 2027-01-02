import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];

const size = 70_000;
const entry = "tests/helpers/servers/held-check-server.ts";
const heldRefresh = (app: Application) => join(app.directory, "state", "held-refresh");

const episodes = () => ({ "Episode 1.mkv": randomBytes(size), "Episode 2.mkv": randomBytes(size) });

const detailOf = async (client: Client, id: string) => success(await client.torrents({ id }).get());

const seeding = async (client: Client, id: string) =>
  await waitFor(
    async () => await detailOf(client, id),
    ({ status }) => status === "seeding",
  );

test.each(["paused", "stopped"])(
  "a seed %s right after its last block counts everything it sent",
  async (end) => {
    await using seed = await application({ entry });
    const torrent = await seededSeason(seed, episodes());
    await seeding(torrent.server.client, torrent.id);
    await using app = await application();
    const { client } = await app.start();
    success(await client.torrents.file.post({ file: torrent.file, paused: "false" }));
    await Bun.write(heldRefresh(seed), "");
    await torrent.connect(client);
    await seeding(client, torrent.id);
    expect((await detailOf(torrent.server.client, torrent.id)).uploaded).toBe(0);
    if (end === "paused") {
      await torrent.disconnect();
    } else {
      await torrent.server.stop();
    }
    const last = end === "paused" ? torrent.server.client : (await seed.start()).client;
    expect((await detailOf(last, torrent.id)).uploaded).toBe(2 * size);
    expect(success(await last.state.get()).session.uploaded).toBe(2 * size);
  },
  60_000,
);

test("a download paused right after its last block counts everything it received", async () => {
  await using seed = await application();
  const contents = episodes();
  const torrent = await seededSeason(seed, contents);
  await using app = await application({ entry });
  const { client } = await app.start();
  success(await client.torrents.file.post({ file: torrent.file, paused: "true" }));
  success(
    await client.torrents({ id: torrent.id }).files({ index: "1" }).put({ priority: "skip" }),
  );
  success(await client.torrents({ id: torrent.id }).resume.post());
  await torrent.connect(client);
  const { received } = await seeding(client, torrent.id);
  expect(received).toBeLessThan(2 * size);
  await Bun.write(heldRefresh(app), "");
  success(
    await client.torrents({ id: torrent.id }).files({ index: "1" }).put({ priority: "normal" }),
  );
  await torrent.connect(client);
  const path = join(app.downloadPath, "Season", "Episode 2.mkv");
  await waitFor(
    async () => Buffer.from(await Bun.file(path).bytes()),
    (bytes) => bytes.equals(contents["Episode 2.mkv"]),
  );
  expect((await detailOf(client, torrent.id)).received).toBe(received);
  success(await client.torrents({ id: torrent.id }).pause.post());
  await rm(heldRefresh(app));
  expect((await detailOf(client, torrent.id)).received).toBe(2 * size);
}, 60_000);

test("a torrent pauses soon when the engine does not answer", async () => {
  await using seed = await application({ entry: "tests/helpers/servers/silent-engine-server.ts" });
  const { disconnect, id, server } = await seededSeason(seed, episodes());
  await seeding(server.client, id);
  await Bun.write(join(seed.directory, "state", "silent-engine"), "");
  const from = performance.now();
  await disconnect();
  expect(performance.now() - from).toBeLessThan(3000);
  expect(await detailOf(server.client, id)).toMatchObject({ error: null, status: "paused" });
}, 60_000);
