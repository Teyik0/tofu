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
  upstream.state.failSource = false;
  success(await server.client.discover.post({ query: "Example", sources: ["nyaa"] }));
  await server.stop();
  server = await app.start();
  const recovered = success(await server.client.automation.get());
  expect(recovered.plugins.find((plugin) => plugin.id === "nyaa")?.error).toBeNull();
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

test("V3X validates its key, hides it from clients and downloads the torrent file", async () => {
  await using source = await peer();
  await using upstream = provider(source);
  await using app = await application({
    entry: "tests/helpers/servers/providers-server.ts",
    provider: upstream.url,
  });
  const { client } = await app.start();
  const v3x = client.plugins({ id: "v3x" });
  expect((await v3x.put({ enabled: true })).status).toBe(400);
  const rejected = await v3x.connect.post({ apiKey: "wrong-key", enabled: true });
  expect(rejected.status).toBe(400);
  expect(rejected.error?.value).toMatchObject({
    detail:
      "V3X rejected this API key. Check that it has the Torznab scope, or generate a new key.",
  });
  const requests = upstream.state.v3xRequests.length;
  for (const link of [
    "https://c411.org/api/torznab?apikey=test-v3x-key",
    "https://api.v3x.club/torznab/other?apikey=test-v3x-key",
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each rejected link is checked against the same stored plugin.
    expect((await v3x.connect.post({ apiKey: link, enabled: true })).status).toBe(400);
  }
  expect(upstream.state.v3xRequests).toHaveLength(requests);
  const connected = success(
    await v3x.connect.post({
      apiKey: "https://api.v3x.club/torznab/api?apikey=test-v3x-key",
      enabled: true,
    }),
  );
  expect(connected.plugins.find((plugin) => plugin.id === "v3x")).toMatchObject({
    enabled: true,
    hasApiKey: true,
  });
  expect(JSON.stringify(connected)).not.toContain("test-v3x-key");

  const found = success(await client.discover.post({ query: "Example s1e1", sources: ["v3x"] }));
  expect(found.errors).toEqual([]);
  expect(upstream.state.v3xRequests.at(-1)).toBe(
    "/v3x?t=search&q=Example+S01E01&apikey=test-v3x-key&limit=100",
  );
  const [release] = found.releases;
  if (!release) {
    throw new Error("The V3X release was not found");
  }
  expect(release).toMatchObject({
    downloadUrl: `private:v3x:${release.id}`,
    episode: 1,
    infoHash: source.id,
    pageUrl: "https://v3x.club/torrents/example-id",
    seeders: 12,
    size: 65_536,
    sourceId: "v3x",
  });
  expect(JSON.stringify(found)).not.toContain("test-v3x-key");
  const added = success(
    await client.discover.add.post({
      destinationId: "default",
      id: release.id,
      paused: true,
      sourceId: "v3x",
    }),
  );
  expect(added.id).toBe(source.id);
});
