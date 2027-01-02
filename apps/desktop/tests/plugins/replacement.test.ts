import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { defaultAutomationPreferences } from "../../src/api/modules/automation/helpers/rules";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { rssProvider } from "../helpers/rss-provider";
import { seededSeason } from "../helpers/season";

test("a better version replaces the old one only once every file of it is here", async () => {
  await using old = await peer();
  await using seed = await application();
  const better = await seededSeason(seed, {
    "Episode 1.mkv": Buffer.alloc(70_000, 111),
    "Episode 2.mkv": Buffer.alloc(70_000, 112),
  });
  await using upstream = rssProvider({
    id: better.id,
    torrentFile: Buffer.from(await better.file.arrayBuffer()),
  });
  const betterFeed = upstream.state.body;
  upstream.state.body = `<rss><channel><item><guid>old</guid><title>Example - 01 VOSTFR 720p x264</title><link>${old.magnet.replaceAll("&", "&amp;")}</link><nyaa:infoHash>${old.id}</nyaa:infoHash></item></channel></rss>`;
  await using app = await application({ entry: "tests/helpers/servers/providers-server.ts" });
  const { client } = await app.start();
  const [feed] = success(
    await client.plugins.rss.post({ enabled: true, name: "Feed", url: upstream.url }),
  );
  const rule = success(
    await client.automations.post({
      ...defaultAutomationPreferences,
      automatic: true,
      deleteReplacedFiles: true,
      destinationId: "default",
      enabled: true,
      includeExisting: true,
      languages: ["VOSTFR"],
      matchMode: "exact",
      paused: true,
      query: "Example",
      resolutions: ["1080p", "720p"],
      season: null,
      sources: [feed?.id ?? ""],
      title: "Example",
      waitMinutes: 0,
    }),
  );
  const run = async () => success(await client.automations({ id: rule.id }).run.post({}));
  const resume = async (id: string) => success(await client.torrents({ id }).resume.post());
  const seeding = async (id: string) =>
    await waitFor(
      async () => success(await client.torrents({ id }).get()),
      ({ error, status }) => error !== null || status === "seeding",
    );
  const ids = async () => success(await client.state.get()).torrents.map(({ id }) => id);

  await run();
  expect(await ids()).toEqual([old.id]);
  await resume(old.id);
  await seeding(old.id);
  const oldFile = join(app.downloadPath, old.filename);
  expect(existsSync(oldFile)).toBe(true);

  upstream.state.body = betterFeed;
  await run();
  expect(await ids()).toContain(better.id);
  const episode = client.torrents({ id: better.id }).files({ index: "1" });
  success(await episode.put({ priority: "skip" }));
  await resume(better.id);
  await better.connect(client);
  expect(await seeding(better.id)).toMatchObject({ error: null, progress: 1 });
  await run();
  expect(await ids()).toContain(old.id);
  expect(existsSync(oldFile)).toBe(true);

  success(await episode.put({ priority: "normal" }));
  await better.connect(client);
  await waitFor(
    async () => success(await client.torrents({ id: better.id }).get()),
    ({ downloaded, length, status }) => downloaded === length && status === "seeding",
  );
  await run();
  expect(await ids()).toEqual([better.id]);
  expect(existsSync(oldFile)).toBe(false);
}, 60_000);
