import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { defaultAutomationPreferences } from "../../src/api/modules/automation/helpers/rules";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { provider } from "../helpers/provider";

test("an automation downloads a new matching release into its destination exactly once", async () => {
  await using source = await peer();
  await using upstream = provider(source);
  upstream.state.published = false;
  await using app = await application({
    entry: "tests/helpers/servers/providers-server.ts",
    provider: upstream.url,
  });
  const server = await app.start();
  const { client } = server;
  success(await client.plugins({ id: "nyaa" }).put({ enabled: true }));
  const destination = success(
    await client.destinations.post({
      downloadPath: join(app.directory, "automated"),
      name: "Anime",
    }),
  );
  const draft = {
    ...defaultAutomationPreferences,
    destinationId: destination.id,
    enabled: true,
    includeExisting: false,
    matchMode: "exact" as const,
    query: "Example",
    season: null,
    title: "Example",
  };
  const rule = success(
    await client.automations.post({
      ...draft,
      automatic: true,
      enabled: true,
      includeExisting: false,
      languages: ["VOSTFR"],
      matchMode: "exact",
      paused: false,
      sources: ["nyaa"],
      title: "Example",
      waitMinutes: 0,
    }),
  );
  success(await client.automations({ id: rule.id }).run.post({}));
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  upstream.state.published = true;
  const detected = success(await client.automations({ id: rule.id }).run.post({}));
  expect(detected.decisions).toContainEqual(
    expect.objectContaining({ status: "added", torrentId: source.id }),
  );
  const completed = await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expect(completed.destinationId).toBe(destination.id);
  expectBytes(
    await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  const repeated = success(await client.automations({ id: rule.id }).run.post({}));
  expect(repeated.decisions.filter((decision) => decision.status === "added")).toHaveLength(1);
  expect(success(await client.state.get()).torrents).toHaveLength(1);
  success(
    await client.settings.patch({
      seeding: { action: "remove", inactiveMinutes: -1, minutes: 0, ratio: -1 },
    }),
  );
  await waitFor(
    async () => success(await client.state.get()).torrents.length,
    (count) => count === 0,
  );
  const afterRemoval = success(await client.automations({ id: rule.id }).run.post({}));
  expect(afterRemoval.decisions.filter((decision) => decision.status === "added")).toHaveLength(1);
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  await server.stop();
  {
    using db = new Database(join(app.directory, "state/tofu.sqlite"));
    db.run("UPDATE automations SET value = json_remove(value, '$.revision') WHERE id = ?", [
      rule.id,
    ]);
  }
  const restarted = await app.start();
  const restored = success(await restarted.client.automation.get());
  expect(restored.automations).toContainEqual(
    expect.objectContaining({ id: rule.id, revision: 0 }),
  );
  expect(restored.decisions).toContainEqual(
    expect.objectContaining({ status: "added", torrentId: source.id }),
  );
});

test("disabled sources leave searches and never delay an automation", async () => {
  await using source = await peer();
  await using upstream = provider(source);
  await using app = await application({
    entry: "tests/helpers/servers/providers-server.ts",
    provider: upstream.url,
  });
  const { client } = await app.start();
  success(await client.plugins({ id: "nyaa" }).put({ enabled: true }));
  const found = success(await client.discover.post({ query: "Example" }));
  expect(found.releases.map((release) => release.sourceId)).toEqual(["nyaa"]);
  const rule = success(
    await client.automations.post({
      ...defaultAutomationPreferences,
      codecs: [],
      destinationId: "default",
      enabled: true,
      includeExisting: true,
      matchMode: "exact",
      query: "Example",
      season: null,
      sources: ["tsundere", "nyaa"],
      title: "Example",
      waitMinutes: 60,
    }),
  );
  const ran = success(await client.automations({ id: rule.id }).run.post({}));
  expect(ran.decisions.map((decision) => decision.status)).toEqual(["added"]);

  success(await client.plugins({ id: "nyaa" }).put({ enabled: false }));
  expect(success(await client.discover.post({ query: "Example" })).releases).toEqual([]);
  const refused = await client.discover.add.post({
    destinationId: "default",
    id: "episode-1",
    paused: true,
    sourceId: "nyaa",
  });
  expect(refused.error?.status).toBe(409);
  const { automations } = success(await client.automation.get());
  expect(automations.map((item) => item.status)).toEqual(["source-disabled"]);
});

test("a limit removes a better version only after it has replaced the old one", async () => {
  await using first = await peer(undefined, "Example 01 x264.mkv");
  await using better = await peer(undefined, "Example 01 x265.mkv");
  await using upstream = provider(first, better);
  await using app = await application({
    entry: "tests/helpers/servers/providers-server.ts",
    provider: upstream.url,
  });
  const { client } = await app.start();
  success(await client.plugins({ id: "nyaa" }).put({ enabled: true }));
  const rule = success(
    await client.automations.post({
      ...defaultAutomationPreferences,
      destinationId: "default",
      enabled: true,
      includeExisting: true,
      matchMode: "exact",
      query: "Example",
      season: null,
      sources: ["nyaa"],
      title: "Example",
    }),
  );
  success(await client.automations({ id: rule.id }).run.post({}));
  await waitFor(
    async () => success(await client.torrents({ id: first.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const unlimited = { action: null, inactiveMinutes: -1, minutes: -1, ratio: -1 };
  success(await client.torrents({ id: first.id }).options.patch({ seeding: unlimited }));
  success(
    await client.settings.patch({
      seeding: { action: "remove", inactiveMinutes: -1, minutes: 0, ratio: -1 },
    }),
  );
  upstream.state.betterPublished = true;
  success(await client.automations({ id: rule.id }).run.post({}));
  await waitFor(
    async () => success(await client.torrents({ id: better.id }).get()),
    (torrent) => torrent.seedLimitReached === "time",
  );
  const sweepMs = 6000;
  await Bun.sleep(sweepMs);
  expect(success(await client.state.get()).torrents).toHaveLength(2);
  const empty = success(
    await client.destinations.post({
      downloadPath: join(app.directory, "empty"),
      name: "Empty",
      seeding: null,
    }),
  );
  const seeding = { action: "remove" as const, inactiveMinutes: null, minutes: 0, ratio: null };
  expect(
    success(await client.seeding.preview.post({ change: "category", id: empty.id, seeding })),
  ).toEqual({ listedElsewhere: 0, pause: 0, remove: 0 });
  const { decisions: replaced } = success(await client.automations({ id: rule.id }).run.post({}));
  expect(replaced).toContainEqual(
    expect.objectContaining({
      reason: "Better version downloaded · old files kept",
      status: "added",
    }),
  );
  await waitFor(
    async () => success(await client.state.get()).torrents.length,
    (count) => count === 0,
  );
  expect(success(await client.seeding.removals.get()).map(({ id }) => id)).toEqual([better.id]);
});
