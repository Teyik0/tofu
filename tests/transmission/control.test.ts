import { expect, test } from "bun:test";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { transmissionServer } from "../helpers/transmission-server";

test("a Transmission server is configured, read, and controlled through RPC", async () => {
  using transmission = transmissionServer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.plugins({ id: "transmission" }).put({ enabled: true }));

  const created = success(
    await client.transmission.servers.post({
      name: "Remote daemon",
      origin: transmission.url,
      rpcPath: "/transmission/rpc",
    }),
  );
  expect(success(await client.transmission.servers.get())).toHaveLength(1);

  const state = success(await client.transmission.servers({ id: created.id }).state.get());
  expect(transmission.calls).toContain("session-get");
  expect(state.session.version).toBe("2.83 (30)");
  expect(state.session.torrentCount).toBe(1);
  expect(state.session.peerLimitGlobal).toBe(1000);
  expect(state.session.peerLimitPerTorrent).toBe(50);
  expect(state.session.seedRatioLimit).toBe(2);
  expect(state.session.idleSeedingLimit).toBe(30);
  expect(state.torrents[0]?.state).toBe("downloading");
  expect(state.torrents[0]?.progress).toBe(0.25);
  expect(state.torrents[0]?.eta).toBe(120);

  success(
    await client.transmission.servers({ id: created.id }).action.post({ action: "stop", ids: [1] }),
  );
  expect(transmission.calls).toContain("torrent-stop");
  const stopped = success(await client.transmission.servers({ id: created.id }).state.get());
  expect(stopped.torrents[0]?.state).toBe("stopped");

  success(
    await client.transmission.servers({ id: created.id }).action.post({
      action: "start-now",
      ids: [1],
    }),
  );
  expect(transmission.calls).toContain("torrent-start-now");

  const added = success(
    await client.transmission.servers({ id: created.id }).torrents.post({
      paused: true,
      source: "magnet:?xt=urn:btih:example",
    }),
  );
  expect(added.infoHash).toHaveLength(40);
  expect(transmission.torrents).toHaveLength(2);

  const limits = success(
    await client.transmission.servers({ id: created.id }).limits.put({
      downloadLimit: 500,
      downloadLimited: true,
      idleSeedingLimit: 45,
      idleSeedingLimitEnabled: true,
      peerLimitGlobal: 200,
      peerLimitPerTorrent: 25,
      seedRatioLimit: 1.5,
      seedRatioLimited: true,
    }),
  );
  expect(limits.downloadLimit).toBe(500);
  expect(limits.downloadLimited).toBe(true);
  expect(limits.peerLimitGlobal).toBe(200);
  expect(limits.peerLimitPerTorrent).toBe(25);
  expect(limits.seedRatioLimit).toBe(1.5);
  expect(limits.seedRatioLimited).toBe(true);
  expect(limits.idleSeedingLimit).toBe(45);
  expect(limits.idleSeedingLimitEnabled).toBe(true);

  success(
    await client.transmission
      .servers({ id: created.id })
      .torrents({ torrentId: "1" })
      .files.put({ wanted: [0] }),
  );
  expect(transmission.files.wanted).toEqual([[0]]);
  expect(transmission.files.unwanted).toEqual([[1]]);
  const afterSelection = success(
    await client.transmission.servers({ id: created.id }).torrents({ torrentId: "1" }).get(),
  );
  expect(afterSelection.files.map((file) => file.wanted)).toEqual([true, false]);

  const missing = await client.transmission
    .servers({ id: created.id })
    .torrents({ torrentId: "999" })
    .files.put({ wanted: [0] });
  expect(missing.error?.status).toBe(404);

  const invalidId = await client.transmission
    .servers({ id: created.id })
    .torrents({ torrentId: "0x1" })
    .get();
  expect(invalidId.error?.status).toBe(400);

  const detail = success(
    await client.transmission.servers({ id: created.id }).torrents({ torrentId: "1" }).get(),
  );
  expect(detail.files).toHaveLength(2);
  expect(detail.files[0]?.name).toBe("example.bin");
  expect(detail.magnetLink).toContain("magnet:?xt=urn:btih:");
  expect(detail.addedDate).toBe(1_700_000_000);
  expect(detail.secondsDownloading).toBe(3600);
  expect(detail.trackers[0]?.seederCount).toBe(4);
  expect(detail.peers[0]?.address).toBe("203.0.113.5:51413");
  expect(detail.honorsSessionLimits).toBe(true);

  success(
    await client.transmission.servers({ id: created.id }).action.post({
      action: "reannounce",
      ids: [1],
    }),
  );
  expect(transmission.calls).toContain("torrent-reannounce");

  success(
    await client.transmission.servers({ id: created.id }).torrents.delete({
      deleteLocalData: true,
      ids: [1],
    }),
  );
  expect(transmission.deleted).toContainEqual({ deleteLocalData: true, ids: [1] });
  expect(transmission.torrents).toHaveLength(1);

  success(await client.transmission.servers({ id: created.id }).delete());
  expect(success(await client.transmission.servers.get())).toHaveLength(0);
});

test("Transmission credentials reach the daemon and rejections surface as 401", async () => {
  using transmission = transmissionServer({ password: "secret", username: "tofu" });
  await using app = await application();
  const { client } = await app.start();
  success(await client.plugins({ id: "transmission" }).put({ enabled: true }));

  const withoutUsername = await client.transmission.servers.post({
    name: "Remote daemon",
    origin: transmission.url,
    password: "secret",
    rpcPath: "/transmission/rpc",
  });
  expect(withoutUsername.error?.status).toBe(400);

  const malformed = await client.transmission.servers.post({
    name: "Remote daemon",
    origin: "https://example.com:bad",
    rpcPath: "/transmission/rpc",
  });
  expect(malformed.error?.status).toBe(422);

  const withCredentials = await client.transmission.servers.post({
    name: "Remote daemon",
    origin: "https://user:secret@example.com",
    rpcPath: "/transmission/rpc",
  });
  expect(withCredentials.error?.status).toBe(422);

  const created = success(
    await client.transmission.servers.post({
      name: "Remote daemon",
      origin: transmission.url,
      password: "wrong",
      rpcPath: "/transmission/rpc",
      username: "tofu",
    }),
  );
  expect(created.hasPassword).toBe(true);
  expect("password" in created).toBe(false);
  const denied = await client.transmission.servers({ id: created.id }).state.get();
  expect(denied.error?.status).toBe(401);

  success(
    await client.transmission.servers({ id: created.id }).put({
      name: "Remote daemon",
      origin: transmission.url,
      password: "secret",
      rpcPath: "/transmission/rpc",
      username: "tofu",
    }),
  );
  const state = success(await client.transmission.servers({ id: created.id }).state.get());
  expect(state.torrents).toHaveLength(1);
});

test("Transmission 4.1 negotiates JSON-RPC 2.0", async () => {
  using transmission = transmissionServer({ mode: "jsonrpc" });
  await using app = await application();
  const { client } = await app.start();
  success(await client.plugins({ id: "transmission" }).put({ enabled: true }));
  const created = success(
    await client.transmission.servers.post({
      name: "Remote daemon",
      origin: transmission.url,
      rpcPath: "/transmission/rpc",
    }),
  );

  const state = success(await client.transmission.servers({ id: created.id }).state.get());
  expect(state.torrents).toHaveLength(1);
  expect(state.session.version).toBe("2.83 (30)");
  expect(transmission.served).toEqual(["jsonrpc", "jsonrpc", "jsonrpc"]);

  success(
    await client.transmission.servers({ id: created.id }).action.post({ action: "stop", ids: [1] }),
  );
  expect(transmission.calls).toContain("torrent-stop");
  expect(transmission.served.every((protocol) => protocol === "jsonrpc")).toBe(true);
});

test("a daemon that rejects JSON-RPC methods falls back to the legacy protocol", async () => {
  using transmission = transmissionServer({ mode: "jsonrpc-reject" });
  await using app = await application();
  const { client } = await app.start();
  success(await client.plugins({ id: "transmission" }).put({ enabled: true }));
  const created = success(
    await client.transmission.servers.post({
      name: "Remote daemon",
      origin: transmission.url,
      rpcPath: "/transmission/rpc",
    }),
  );

  const state = success(await client.transmission.servers({ id: created.id }).state.get());
  expect(state.torrents).toHaveLength(1);
  expect(transmission.served[0]).toBe("jsonrpc");
  expect(transmission.served).toContain("legacy");
});

test("management devices cannot change limits, choose folders or delete files", async () => {
  using transmission = transmissionServer();
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.plugins({ id: "transmission" }).put({ enabled: true }));
  const created = success(
    await client.transmission.servers.post({
      name: "Remote daemon",
      origin: transmission.url,
      rpcPath: "/transmission/rpc",
    }),
  );
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Phone",
      role: "management",
    }),
  );
  const sharing = await client.connections.put({
    enabled: true,
    proxyOrigin: "https://tofu.example.test",
    transport: "proxy",
  });
  success(sharing);
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Phone",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  success(paired);
  const phone = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;

  success(await phone.transmission.servers.get());
  success(await phone.transmission.servers({ id: created.id }).state.get());
  expect(
    (
      await phone.transmission.servers({ id: created.id }).limits.put({
        downloadLimit: 1,
        downloadLimited: true,
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await phone.transmission.servers({ id: created.id }).torrents.post({
        downloadDir: "/downloads/phone",
        source: "magnet:?xt=urn:btih:phone",
      })
    ).status,
  ).toBe(403);
  success(
    await phone.transmission.servers({ id: created.id }).torrents.post({
      source: "magnet:?xt=urn:btih:phone",
    }),
  );
  expect(
    (
      await phone.transmission.servers({ id: created.id }).torrents.delete({
        deleteLocalData: true,
        ids: [1],
      })
    ).status,
  ).toBe(403);
  success(
    await phone.transmission.servers({ id: created.id }).torrents.delete({
      deleteLocalData: false,
      ids: [1],
    }),
  );
});

test("plugin switches control sidebar entries and Transmission access", async () => {
  using transmission = transmissionServer();
  await using app = await application();
  const first = await app.start();
  const enabledPlugins = async (client: typeof first.client) =>
    success(await client.state.get({ query: { detail: "false" } })).host?.enabledPlugins;
  expect(await enabledPlugins(first.client)).toEqual([]);
  const created = success(
    await first.client.transmission.servers.post({
      name: "Remote daemon",
      origin: transmission.url,
      rpcPath: "/transmission/rpc",
    }),
  );
  const refused = await first.client.transmission.servers({ id: created.id }).state.get();
  expect(refused.error?.status).toBe(409);
  expect(transmission.calls).toEqual([]);
  await first.stop();

  const second = await app.start();
  expect(await enabledPlugins(second.client)).toEqual(["transmission"]);
  success(await second.client.transmission.servers({ id: created.id }).state.get());
  success(await second.client.plugins({ id: "anilist" }).put({ enabled: true }));
  success(await second.client.plugins({ id: "transmission" }).put({ enabled: false }));
  expect(await enabledPlugins(second.client)).toEqual(["anilist"]);
  await second.stop();

  const third = await app.start();
  expect(await enabledPlugins(third.client)).toEqual(["anilist"]);
});

test("a stored Transmission password is not used for another address", async () => {
  using transmission = transmissionServer({ password: "secret", username: "tofu" });
  using other = transmissionServer({ password: "secret", username: "tofu" });
  await using app = await application();
  const { client } = await app.start();
  success(await client.plugins({ id: "transmission" }).put({ enabled: true }));
  const settings = {
    name: "Remote daemon",
    origin: transmission.url,
    rpcPath: "/transmission/rpc",
    username: "tofu",
  };
  const { id } = success(
    await client.transmission.servers.post({ ...settings, password: "secret" }),
  );
  const server = client.transmission.servers({ id });

  success(await server.put({ ...settings, name: "Renamed", origin: `${transmission.url}/` }));
  success(await server.state.get());

  expect((await server.put({ ...settings, origin: other.url })).status).toBe(400);
  expect((await server.put({ ...settings, rpcPath: "/other/rpc" })).status).toBe(400);
  success(await server.state.get());
  expect(other.calls).toHaveLength(0);

  success(await server.put({ ...settings, origin: other.url, password: "secret" }));
  success(await server.state.get());
  expect(other.calls).not.toHaveLength(0);
});
