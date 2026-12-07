import { expect, test } from "bun:test";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { provider } from "../helpers/provider";
import { releaseProvider } from "../helpers/release-provider";

test("source configuration persists, releases are searchable and provider failures are reported", async () => {
  await using source = await peer();
  await using upstream = provider(source);
  await using app = await application({
    entry: "tests/helpers/servers/providers-server.ts",
    provider: upstream.url,
  });
  let server = await app.start();
  const initial = success(await server.client.automation.get());
  expect(initial.plugins.find((plugin) => plugin.id === "nyaa")?.enabled).toBe(false);
  const response = await server.client.plugins({ id: "nyaa" }).put({ enabled: true });
  const configured = success(response);
  expect(configured.plugins.find((plugin) => plugin.id === "nyaa")?.enabled).toBe(true);
  expect(JSON.parse(response.response.headers.get("x-furin-queries") ?? "[]")).toContainEqual({
    id: "/api/automation",
    scope: {},
  });
  const updated = success(await server.client.automation.get());
  expect(updated.plugins.find((plugin) => plugin.id === "nyaa")?.enabled).toBe(true);
  const found = success(await server.client.discover.post({ query: "Example", sources: ["nyaa"] }));
  expect(found.errors).toEqual([]);
  expect(found.releases).toHaveLength(1);
  expect(found.releases[0]).toMatchObject({
    episode: 1,
    id: "episode-1",
    infoHash: source.id,
    sourceId: "nyaa",
  });
  await server.stop();
  server = await app.start();
  const saved = success(await server.client.automation.get());
  expect(saved.plugins.find((plugin) => plugin.id === "nyaa")?.enabled).toBe(true);
  upstream.state.failSource = true;
  const tested = await server.client.plugins({ id: "nyaa" }).test.post();
  expect(tested.status).toBe(502);
  expect(tested.error?.value).toMatchObject({ detail: "Source unavailable (HTTP 503)" });
  const failed = success(
    await server.client.discover.post({ query: "Example", sources: ["nyaa"] }),
  );
  expect(failed.releases).toEqual([]);
  expect(failed.errors).toEqual([{ message: expect.stringContaining("503"), sourceId: "nyaa" }]);
});

test("C411 uses Torznab season filters for series searches", async () => {
  await using upstream = releaseProvider();
  upstream.state.entries = [
    {
      id: "bookworm-s2",
      title: "Ascendance.of.a.Bookworm.S02.VOSTFR.1080p.WEBRip.Opus.2.0.x265-SR71",
    },
  ];
  await using app = await application({
    entry: "tests/helpers/servers/providers-server.ts",
    provider: upstream.url,
  });
  const { client } = await app.start();
  success(await client.plugins({ id: "c411" }).put({ apiKey: "test-c411-key", enabled: true }));

  const found = success(
    await client.discover.post({ query: "ascendance of a bookworm s2", sources: ["c411"] }),
  );

  expect(found.errors).toEqual([]);
  expect(found.releases.map((release) => release.title)).toEqual([
    "Ascendance.of.a.Bookworm.S02.VOSTFR.1080p.WEBRip.Opus.2.0.x265-SR71",
  ]);
  expect(upstream.state.requests).toHaveLength(1);
  expect(upstream.state.requests[0]).toMatchObject({
    episode: null,
    mode: "tvsearch",
    path: "/c411",
    query: "ascendance of a bookworm",
    season: "2",
  });
});
