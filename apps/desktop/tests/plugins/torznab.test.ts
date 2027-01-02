import { expect, test } from "bun:test";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { defaultAutomationPreferences } from "../../src/api/modules/automation/helpers/rules";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { flushedLogs } from "../helpers/logs";
import { peer } from "../helpers/peer";
import { searchOnlyCaps, torznabKey, torznabProvider } from "../helpers/torznab-provider";

const entry = "tests/helpers/servers/providers-server.ts";

test("a Torznab indexer is searched by season and episode, downloads and survives a restart", async () => {
  await using source = await peer();
  await using upstream = torznabProvider(source);
  await using app = await application({ entry });
  let server = await app.start();
  const [indexer] = success(
    await server.client.plugins.torznab.post({
      apiKey: torznabKey,
      enabled: true,
      name: "Prowlarr",
      url: `${upstream.origin}/1/`,
    }),
  );
  if (!indexer) {
    throw new Error("The indexer was not created");
  }
  expect(indexer).toMatchObject({ hasApiKey: true, name: "Prowlarr", url: upstream.url });
  expect(indexer.id).toStartWith("torznab.");
  expect(JSON.stringify(indexer)).not.toContain(torznabKey);
  upstream.state.queries.length = 0;
  const search = async (query: string) =>
    success(await server.client.discover.post({ query, sources: [indexer.id] }));
  const found = await search("Example S01E02");
  expect(found.errors).toEqual([]);
  expect(found.releases).toHaveLength(1);
  expect(found.releases[0]).toMatchObject({ episode: 2, season: 1, seeders: 12 });
  expect(JSON.stringify(found)).not.toContain(torznabKey);
  await search("Example S01");
  await search("Example movie");
  expect(upstream.state.queries).toEqual([
    { ep: "2", extended: "1", limit: "50", q: "Example", season: "1", t: "tvsearch" },
    { extended: "1", limit: "50", q: "Example", season: "1", t: "tvsearch" },
    { extended: "1", limit: "50", q: "Example movie", t: "search" },
  ]);

  await server.stop();
  server = await app.start();
  expect(success(await server.client.plugins.torznab.get())).toEqual([indexer]);
  const [release] = (await search("Example S01E02")).releases;
  if (!release) {
    throw new Error("The indexer returned no release after a restart");
  }
  upstream.state.magnetRedirect = true;
  const added = success(
    await server.client.discover.add.post({
      destinationId: "default",
      id: release.id,
      paused: true,
      sourceId: indexer.id,
    }),
  );
  expect(added.id).toBe(source.id);
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: true }));
  upstream.state.magnetRedirect = false;
  success(
    await server.client.discover.add.post({
      destinationId: "default",
      id: release.id,
      paused: true,
      sourceId: indexer.id,
    }),
  );
  expect(success(await server.client.torrents({ id: source.id }).get()).files[0]?.name).toBe(
    source.filename,
  );
  expect(success(await server.client.plugins.torznab({ id: indexer.id }).delete())).toEqual([]);
  expect(await flushedLogs(app.directory, server.url)).not.toContain(torznabKey);
});

test("a malformed result is left out, and a document that declares entities is refused", async () => {
  await using upstream = torznabProvider();
  await using app = await application({ entry });
  const { client } = await app.start();
  const [indexer] = success(
    await client.plugins.torznab.post({
      apiKey: torznabKey,
      enabled: true,
      name: "Indexer",
      url: upstream.url,
    }),
  );
  if (!indexer) {
    throw new Error("The indexer was not created");
  }
  const search = async (query: string) =>
    success(await client.discover.post({ query, sources: [indexer.id] }));
  upstream.state.extraItems =
    "<item><title><b>Nested</b><b>title</b></title><guid>broken</guid></item><item>text</item>";
  const partial = await search("Partial");
  expect(partial.errors).toEqual([]);
  expect(partial.releases.map((release) => release.title)).toEqual([
    "Example S01E02 VOSTFR 1080p x264",
  ]);
  upstream.state.extraItems = "";
  upstream.state.declaration = '<!DOCTYPE rss [<!ENTITY a "expanded">]>';
  const refused = await search("Entities");
  expect(refused.releases).toEqual([]);
  expect(refused.errors).toHaveLength(1);
});

test("an indexer without season search receives plain queries, also from automation rules", async () => {
  await using upstream = torznabProvider();
  upstream.state.caps = searchOnlyCaps;
  await using app = await application({ entry });
  const { client } = await app.start();
  const [indexer] = success(
    await client.plugins.torznab.post({
      apiKey: torznabKey,
      enabled: true,
      name: "Jackett",
      url: `${upstream.url}?t=search&apikey=ignored`,
    }),
  );
  if (!indexer) {
    throw new Error("The indexer was not created");
  }
  upstream.state.queries.length = 0;
  const draft = {
    ...defaultAutomationPreferences,
    afterEpisode: 0,
    automatic: false,
    destinationId: "default",
    enabled: true,
    includeExisting: true,
    matchMode: "exact" as const,
    query: "Example",
    season: 1,
    sources: [indexer.id],
    title: "Example",
    waitMinutes: 0,
  };
  const preview = success(await client.automations.preview.post(draft));
  expect(preview.errors).toEqual([]);
  expect(
    preview.candidates.filter((candidate) => !candidate.reason).map((item) => item.release.title),
  ).toEqual(["Example S01E02 VOSTFR 1080p x264"]);
  expect(upstream.state.queries).toEqual([
    { extended: "1", limit: "100", q: "Example S01", t: "search" },
  ]);
  upstream.state.caps = `<caps><searching><search available="yes"/><tv-search available="yes" supportedParams="q,season,ep"/></searching></caps>`;
  success(await client.plugins({ id: indexer.id }).test.post());
  upstream.state.queries.length = 0;
  const rule = success(await client.automations.post(draft));
  const checked = success(await client.automations({ id: rule.id }).run.post({}));
  expect(checked.decisions).toContainEqual(
    expect.objectContaining({ automationId: rule.id, status: "review" }),
  );
  expect(upstream.state.queries).toContainEqual({
    extended: "1",
    limit: "100",
    q: "Example",
    season: "1",
    t: "tvsearch",
  });
  expect(JSON.stringify(checked)).not.toContain(torznabKey);
});

test("Torznab failures are explicit and never reveal the API key", async () => {
  await using upstream = torznabProvider();
  await using other = torznabProvider();
  await using app = await application({ entry });
  const { client, url } = await app.start();
  const input = { apiKey: torznabKey, enabled: true, name: "Indexer", url: upstream.url };
  const wrongKey = await client.plugins.torznab.post({ ...input, apiKey: "wrong-torznab-key" });
  expect(wrongKey.status).toBe(400);
  expect(wrongKey.error?.value).toMatchObject({
    detail: "The indexer rejected the API key. Check it and try again.",
  });
  expect(JSON.stringify(wrongKey.error)).not.toContain("wrong-torznab-key");
  expect(
    (await client.plugins.torznab.post({ ...input, url: `${upstream.origin}/web` })).status,
  ).toBe(502);
  expect((await client.plugins.torznab.post({ ...input, url: "file:///etc/passwd" })).status).toBe(
    422,
  );
  expect(success(await client.plugins.torznab.get())).toEqual([]);

  const [indexer] = success(await client.plugins.torznab.post(input));
  if (!indexer) {
    throw new Error("The indexer was not created");
  }
  const moved = await client.plugins
    .torznab({ id: indexer.id })
    .put({ enabled: true, name: "Indexer", url: other.url });
  expect(moved.status).toBe(400);
  expect(other.state.queries).toEqual([]);
  success(
    await client.plugins
      .torznab({ id: indexer.id })
      .put({ apiKey: "", enabled: true, name: "Renamed", url: upstream.url }),
  );
  const search = async (query: string) =>
    success(await client.discover.post({ query, sources: [indexer.id] }));
  upstream.state.error = {
    body: `<error code="201" description="Incorrect parameter near ${torznabKey}"/>`,
    status: 200,
  };
  const refused = JSON.stringify((await search("Refused")).errors);
  expect(refused).toContain("Incorrect parameter near …");
  expect(refused).not.toContain(torznabKey);
  upstream.state.error = { body: "<html>Bad gateway</html>", status: 502 };
  expect(JSON.stringify((await search("Unavailable")).errors)).toContain("HTTP 502");
  upstream.state.error = { headers: { "retry-after": "600" }, status: 429 };
  expect(JSON.stringify((await search("Limited")).errors)).toContain("request limit");
  upstream.state.error = null;
  const sent = upstream.state.queries.length;
  expect((await search("Still limited")).releases).toEqual([]);
  expect(upstream.state.queries).toHaveLength(sent);
  success(await client.plugins({ id: indexer.id }).test.post());
  expect((await search("Available again")).releases).toHaveLength(1);
  upstream.state.key = "rotated-torznab-key";
  expect(JSON.stringify((await search("Rotated")).errors)).toContain("rejected the API key");
  const written = await flushedLogs(app.directory, url);
  expect(written).toContain("/api/plugins/torznab");
  expect(written).not.toContain(torznabKey);
  expect(written).not.toContain("wrong-torznab-key");
});

test("other devices use Torznab indexers without receiving the API key", async () => {
  await using upstream = torznabProvider();
  await using app = await application({ entry });
  const { client, url } = await app.start();
  const input = { apiKey: torznabKey, enabled: true, name: "Private indexer", url: upstream.url };
  const [indexer] = success(await client.plugins.torznab.post(input));
  if (!indexer) {
    throw new Error("The indexer was not created");
  }
  const invite = async (role: "administration" | "management") =>
    success(
      await client.access.invitations.post({
        canDeleteFiles: false,
        expiresInMinutes: 10,
        label: role,
        role,
      }),
    );
  const management = await invite("management");
  const administration = await invite("administration");
  success(
    await client.connections.put({
      enabled: true,
      proxyOrigin: "https://tofu.example.test",
      transport: "proxy",
    }),
  );
  const pairedCookie = async (secret: string) => {
    const paired = await client.auth.pair.post(
      {
        kind: "browser",
        label: "Device",
        nonce: crypto.randomUUID().replaceAll("-", ""),
        secret,
      },
      { headers: { origin: url } },
    );
    success(paired);
    return sessionCookie(paired.response);
  };
  const device = (cookie: string) => treaty<Api>(url, { headers: { cookie, origin: url } }).api;
  const manager = device(await pairedCookie(management.secret));
  expect((await manager.plugins.torznab.get()).status).toBe(403);
  expect((await manager.plugins.torznab.post(input)).status).toBe(403);
  expect((await manager.plugins.torznab({ id: indexer.id }).put(input)).status).toBe(403);
  expect((await manager.plugins.torznab({ id: indexer.id }).delete()).status).toBe(403);
  const found = success(await manager.discover.post({ query: "Example", sources: [indexer.id] }));
  expect(found.releases).toHaveLength(1);
  expect(JSON.stringify(found)).not.toContain(torznabKey);
  expect(JSON.stringify(found)).not.toContain(upstream.origin);
  const administrator = device(await pairedCookie(administration.secret));
  expect(success(await administrator.plugins.torznab.get())).toEqual([indexer]);
  const snapshot = JSON.stringify(success(await administrator.automation.get()));
  expect(snapshot).toContain("Private indexer");
  expect(snapshot).not.toContain(torznabKey);
  expect(snapshot).not.toContain(upstream.origin);
});
