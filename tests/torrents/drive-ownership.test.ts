import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored } from "../helpers/double-claim";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { fatFileSystems, smallVolume } from "../helpers/small-volume";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

const episodes = {
  "Episode 1.mkv": Buffer.alloc(65_536, 5),
  "Episode 2.mkv": Buffer.alloc(65_536, 6),
};
const second = "Episode 2.mkv";
const fatDateStep = 2000;
const begun = Buffer.alloc(30_000, 9);

async function settled(client: Client, id: string) {
  return await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ error, status }) => error !== null || status === "seeding",
    30_000,
  );
}

test.each(
  fatFileSystems.flatMap((fileSystem) => [
    { fileSystem, foreign: false, outcome: "continues in a file it had only begun" },
    { fileSystem, foreign: true, outcome: "refuses another file put there meanwhile" },
  ]),
)(
  "a torrent on a $fileSystem drive that returns $outcome",
  async ({ fileSystem, foreign }) => {
    await using seed = await application();
    const source = await seededSeason(seed, episodes);
    await using drive = await smallVolume({ fileSystem, hardLinks: false });
    await using app = await application();
    let server = await app.start();
    const downloadPath = join(drive.path, "library");
    success(await server.client.destinations({ id: "default" }).put({ downloadPath, name: "D" }));
    success(await server.client.torrents.file.post({ file: source.file, paused: "false" }));
    const path = join(downloadPath, "Season", second);
    await waitFor(
      () => existsSync(path),
      (exists) => exists,
    );
    await server.stop();
    await appendFile(path, begun);
    await drive.disconnect();
    drive.connect();
    if (foreign) {
      await rm(path);
      await Bun.sleep(fatDateStep);
      await Bun.write(path, begun);
      await drive.disconnect();
      drive.connect();
    }

    server = await app.start();
    if (!foreign) {
      await source.connect(server.client);
    }
    const { error, status } = await settled(server.client, source.id);
    if (foreign) {
      expect(error).toContain("Tofu did not create the file");
      await server.stop();
    } else {
      expect({ error, status }).toEqual({ error: null, status: "seeding" });
    }
    const bytes = Buffer.from(await Bun.file(path).bytes());
    expect(bytes.equals(foreign ? begun : episodes[second])).toBe(true);
  },
  90_000,
);

test("a pack with a file that has not begun continues when its drive returns with another number", async () => {
  await using seed = await application();
  const source = await seededSeason(seed, episodes);
  await using app = await application();
  let server = await app.start();
  let torrent = server.client.torrents({ id: source.id });
  success(await server.client.torrents.file.post({ file: source.file, paused: "true" }));
  success(await torrent.files({ index: "1" }).put({ priority: "skip" }));
  success(await torrent.resume.post());
  await source.connect(server.client);
  await settled(server.client, source.id);
  await source.disconnect();
  success(await torrent.files({ index: "1" }).put({ priority: "normal" }));
  await server.stop();
  changeStored(app.directory, source.id, (entry) => {
    for (const recorded of [entry.storageRoot, ...(entry.storageFiles ?? [])]) {
      if (recorded) {
        recorded.dev += 1;
      }
    }
  });

  server = await app.start();
  torrent = server.client.torrents({ id: source.id });
  await source.connect(server.client);
  expect(await settled(server.client, source.id)).toMatchObject({
    error: null,
    status: "seeding",
    storageIssue: null,
  });
  expect(success(await torrent.get()).progress).toBe(1);
}, 60_000);
