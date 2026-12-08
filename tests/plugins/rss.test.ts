import { expect, test } from "bun:test";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { defaultAutomationPreferences } from "../../src/api/modules/automation/helpers/rules";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { rssProvider } from "../helpers/rss-provider";

test("custom RSS sources persist, filter releases, feed regex automations and download privately", async () => {
  await using source = await peer();
  await using upstream = rssProvider(source);
  await using app = await application({ entry: "tests/helpers/servers/providers-server.ts" });
  let server = await app.start();
  const created = success(
    await server.client.plugins.rss.post({
      enabled: true,
      name: "Private feed",
      url: upstream.url,
    }),
  );
  const [feed] = created;
  if (!feed) {
    throw new Error("The RSS source was not created");
  }
  expect(feed.id).toStartWith("rss.");
  const snapshot = success(await server.client.automation.get());
  expect(snapshot.plugins.find((plugin) => plugin.id === feed.id)).toMatchObject({
    enabled: true,
    name: "Private feed",
  });
  expect(JSON.stringify(snapshot)).not.toContain("private-feed-token");
  const found = success(
    await server.client.discover.post({ query: "Example 1080p", sources: [feed.id] }),
  );
  expect(found.errors).toEqual([]);
  expect(found.releases).toHaveLength(1);
  const [release] = found.releases;
  if (!release) {
    throw new Error("The RSS release was not found");
  }
  expect(release.downloadUrl).toStartWith(`private:${feed.id}:`);
  expect(release.pageUrl).toBeNull();
  expect(JSON.stringify(found)).not.toContain("private-download-token");

  const draft = {
    ...defaultAutomationPreferences,
    automatic: false,
    destinationId: "default",
    enabled: true,
    includeExisting: true,
    matchMode: "pattern" as const,
    query: "^Example.*1080p",
    season: null,
    sources: [feed.id],
    title: "^Example.*1080p",
    waitMinutes: 0,
  };
  const preview = success(await server.client.automations.preview.post(draft));
  expect(preview.errors).toEqual([]);
  expect(preview.candidates.filter((candidate) => !candidate.reason)).toHaveLength(1);
  expect(JSON.stringify(preview)).not.toContain("private-download-token");
  const rule = success(await server.client.automations.post(draft));
  success(await server.client.automations({ id: rule.id }).run.post({}));
  const added = success(
    await server.client.discover.add.post({
      destinationId: "default",
      id: release.id,
      paused: false,
      sourceId: feed.id,
    }),
  );
  expect(added.id).toBe(source.id);
  const address = new URL(source.magnet).searchParams.get("x.pe");
  if (!address) {
    throw new Error("The peer did not publish an address");
  }
  success(await server.client.torrents({ id: source.id }).peers.post({ peer: address }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.progress === 1,
  );
  expect(upstream.state.requests.some((url) => url.includes("private-download-token"))).toBe(true);

  success(
    await server.client.plugins
      .rss({ id: feed.id })
      .put({ enabled: false, name: "Renamed feed", url: upstream.url }),
  );
  await server.stop();
  server = await app.start();
  expect(success(await server.client.plugins.rss.get())).toEqual([
    { ...feed, enabled: false, name: "Renamed feed" },
  ]);
  expect(
    success(await server.client.discover.post({ query: "Example", sources: [feed.id] })).releases,
  ).toEqual([]);
  success(await server.client.plugins.rss({ id: feed.id }).delete());
  expect(success(await server.client.plugins.rss.get())).toEqual([]);
  expect(
    success(await server.client.automation.get()).automations.find((item) => item.id === rule.id)
      ?.status,
  ).toBe("source-disabled");
  success(await server.client.automations({ id: rule.id }).run.post({}));
  expect((await server.client.plugins({ id: feed.id }).put({ enabled: true })).status).toBe(404);
  await server.stop();
  server = await app.start();
  expect(success(await server.client.plugins.rss.get())).toEqual([]);
  success(await server.client.automations({ id: rule.id }).run.post({}));
});

test("RSS validation, upstream failures, request limits and source changes remain explicit", async () => {
  await using upstream = rssProvider();
  await using app = await application({ entry: "tests/helpers/servers/providers-server.ts" });
  const { client } = await app.start();
  expect(
    (await client.plugins.rss.post({ enabled: true, name: "Invalid", url: "file:///etc/passwd" }))
      .status,
  ).toBe(422);
  expect(
    (
      await client.plugins.rss.post({
        enabled: true,
        name: "Invalid",
        url: "https://user:password@example.org/feed",
      })
    ).status,
  ).toBe(422);
  const [feed] = success(
    await client.plugins.rss.post({ enabled: true, name: "RSS feed", url: upstream.url }),
  );
  if (!feed) {
    throw new Error("The RSS source was not created");
  }
  upstream.state.body = "<html>Not an RSS feed</html>";
  expect((await client.plugins({ id: feed.id }).test.post()).status).toBe(502);
  upstream.state.body = "x".repeat(8 * 1024 * 1024 + 1);
  expect((await client.plugins({ id: feed.id }).test.post()).status).toBe(502);
  upstream.state.body = "<rss><channel/></rss>";
  upstream.state.status = 503;
  expect((await client.plugins({ id: feed.id }).test.post()).status).toBe(502);
  upstream.state.status = 200;
  const changed = success(
    await client.plugins
      .rss({ id: feed.id })
      .put({ enabled: true, name: "RSS feed", url: upstream.url }),
  );
  expect(changed[0]?.id).toBe(feed.id);
  upstream.state.gate = Promise.withResolvers<void>();
  const searching = client.discover.post({ query: "Example", sources: [feed.id] });
  await waitFor(
    async () => upstream.state.activeRequests,
    (count) => count > 0,
  );
  success(
    await client.plugins
      .rss({ id: feed.id })
      .put({ enabled: false, name: "RSS feed", url: upstream.url }),
  );
  const cancelled = success(await searching);
  expect(cancelled.releases).toEqual([]);
  upstream.state.gate.resolve();
  upstream.state.gate = null;
  success(await client.plugins({ id: feed.id }).put({ dailyLimit: 1, enabled: true }));
  expect((await client.plugins({ id: feed.id }).test.post()).status).toBe(429);
  expect((await client.plugins.rss({ id: "nyaa" }).delete()).status).toBe(404);
});

test("management devices can search RSS releases without reading or changing feed credentials", async () => {
  await using upstream = rssProvider();
  await using app = await application({ entry: "tests/helpers/servers/providers-server.ts" });
  const { client, url } = await app.start();
  const [feed] = success(
    await client.plugins.rss.post({ enabled: true, name: "Private RSS", url: upstream.url }),
  );
  if (!feed) {
    throw new Error("The RSS source was not created");
  }
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Manager",
      role: "management",
    }),
  );
  success(
    await client.connections.put({
      enabled: true,
      proxyOrigin: "https://tofu.example.test",
      transport: "proxy",
    }),
  );
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Manager",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  success(paired);
  const manager = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  expect((await manager.plugins.rss.get()).status).toBe(403);
  expect(
    (await manager.plugins.rss.post({ enabled: true, name: "Denied", url: upstream.url })).status,
  ).toBe(403);
  expect(
    (
      await manager.plugins
        .rss({ id: feed.id })
        .put({ enabled: false, name: "Denied", url: upstream.url })
    ).status,
  ).toBe(403);
  expect((await manager.plugins.rss({ id: feed.id }).delete()).status).toBe(403);
  const found = success(await manager.discover.post({ query: "Example", sources: [feed.id] }));
  expect(found.releases).toHaveLength(1);
  expect(JSON.stringify(found)).not.toContain("private-download-token");
  expect(JSON.stringify(found)).not.toContain("private-feed-token");
});
