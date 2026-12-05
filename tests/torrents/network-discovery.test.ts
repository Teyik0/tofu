import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { defaultTorrentNetwork } from "../../src/api/modules/torrents/network-model";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { dhtNetwork, dhtResolver, ipv6LoopbackAvailable } from "../helpers/dht-network";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { udpProxy } from "../helpers/udp-proxy";
import { udpTracker } from "../helpers/udp-tracker";

const ipv6 = await ipv6LoopbackAvailable();
const directNetwork = {
  ...defaultTorrentNetwork,
  bindAddress: "127.0.0.1",
  dht: false,
  lsd: false,
  natPmp: false,
  natUpnp: false,
  utp: false,
};

test("SOCKS5 resolves the DHT bootstrap remotely and discovers a real peer without trackers or manual peers", async () => {
  await using node = await dhtNetwork(4);
  await using source = await peer(128 * 1024);
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  const sourcePort = Number(endpoint?.split(":").at(-1));
  await node.publish(source.id, sourcePort);
  expect(
    node.announces.some((item) => item.infoHash === source.id && item.port === sourcePort),
  ).toBe(true);
  const credentials = { password: "dht-proxy-secret", username: "tofu-dht" };
  await using proxy = await udpProxy(credentials);
  using resolver = dhtResolver();
  await using app = await application({ entry: "tests/helpers/servers/dht-server.ts" });
  const fixture = join(app.directory, "dht-fixture.json");
  await Bun.write(fixture, JSON.stringify({ nodes: {} }));
  const { client } = await app.start();
  await Bun.write(
    fixture,
    JSON.stringify({ nodes: { 4: { host: "127.0.0.1", port: node.port } } }),
  );
  success(
    await client.settings.patch({
      network: {
        ...directNetwork,
        dht: true,
        proxy: {
          ...credentials,
          dnsResolver: resolver.url,
          host: "127.0.0.1",
          port: proxy.port,
          type: "socks5",
        },
      },
    }),
  );
  expect(success(await client.host.get()).session.networkEffective?.dht).toBe(true);
  success(
    await client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "dht-proxy.torrent"),
      paused: "false",
    }),
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  expect(success(await client.torrents({ id: source.id }).host.get()).trackers).toHaveLength(0);
  expect(resolver.requests.some((request) => request.name === "dht.libtorrent.org")).toBe(true);
  expect(
    proxy.requests.some(
      (request) => request.command === "connect" && request.host === "resolver.invalid",
    ),
  ).toBe(true);
  expect(
    proxy.requests.some((request) => request.command === "udp" && request.port === node.port),
  ).toBe(true);
  expect(
    proxy.requests.some((request) => request.command === "connect" && request.port === sourcePort),
  ).toBe(true);
  expect(node.errors).toHaveLength(0);
  expect(success(await client.health.get()).ready).toBe(true);
});

test("a lost DHT SOCKS association never rebuilds the network with a direct UDP route", async () => {
  await using node = await dhtNetwork(4);
  await using source = await peer();
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  await node.publish(source.id, Number(endpoint?.split(":").at(-1)));
  node.queries.length = 0;
  const credentials = { password: "dht-failure-secret", username: "tofu-dht" };
  await using proxy = await udpProxy(credentials);
  using resolver = dhtResolver();
  await using app = await application({ entry: "tests/helpers/servers/dht-server.ts" });
  const fixture = join(app.directory, "dht-fixture.json");
  await Bun.write(fixture, JSON.stringify({ nodes: {} }));
  const { client } = await app.start();
  const network = {
    ...directNetwork,
    dht: true,
    proxy: {
      ...credentials,
      dnsResolver: resolver.url,
      host: "127.0.0.1",
      port: proxy.port,
      type: "socks5" as const,
    },
  };
  success(await client.settings.patch({ network }));
  await waitFor(
    () => proxy.associations.size,
    (count) => count > 0,
  );
  proxy.state.reject = true;
  proxy.disconnectAssociations();
  await waitFor(
    () => proxy.associations.size,
    (count) => count === 0,
  );
  await Bun.write(
    fixture,
    JSON.stringify({ nodes: { 4: { host: "127.0.0.1", port: node.port } } }),
  );
  const attempts = proxy.state.associationAttempts;
  const update = await client.settings.patch({
    network: { ...network, maxConnections: network.maxConnections + 1 },
  });
  expect(update.error).not.toBeNull();
  expect(proxy.state.associationAttempts).toBeGreaterThan(attempts);
  await Bun.sleep(250);
  expect(node.queries).toHaveLength(0);
  expect(success(await client.host.get()).session.networkError).not.toBeNull();
  proxy.state.reject = false;
  await waitFor(
    async () => success(await client.host.get()).session,
    (session) => session.networkError === null && session.networkEffective?.dht === true,
  );
  success(
    await client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "dht-recovered.torrent"),
      paused: "false",
    }),
  );
  await waitFor(
    () => node.queries.length,
    (count) => count > 0,
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  expect(success(await client.health.get()).ready).toBe(true);
  // Several sequential 15 s waits: a longer budget lets the failing wait report its last value.
}, 60_000);

for (const family of [4, 6] as const) {
  test.skipIf(family === 6 && !ipv6)(
    `SOCKS5 carries real µTP file transfer to an IPv${family} seed with TCP refused`,
    async () => {
      const hostname = family === 6 ? "::1" : "127.0.0.1";
      const network = { ...directNetwork, bindAddress: hostname, utp: true };
      await using source = await application({ entry: "tests/helpers/servers/utp-only-server.ts" });
      const seed = await source.start();
      success(await seed.client.settings.patch({ network }));
      const bytes = randomBytes(256 * 1024);
      const path = join(source.downloadPath, `Proxy micro transport IPv${family}.bin`);
      await Bun.write(path, bytes);
      const created = success(
        await seed.client["torrent-creation"].post({
          comment: "",
          path,
          pieceSize: "16384",
          private: false,
          startSeeding: true,
          trackers: [],
        }),
      );
      const parsed = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
      await waitFor(
        async () => success(await seed.client.torrents({ id: parsed.infoHash }).get()),
        (torrent) => torrent.status === "seeding",
      );
      const seedPort = success(await seed.client.host.get()).session.port;
      const credentials = { password: "utp-proxy-secret", username: "tofu-utp" };
      await using proxy = await udpProxy(credentials);
      await using destination = await application({
        entry: "tests/helpers/servers/utp-only-server.ts",
      });
      const download = await destination.start();
      success(
        await download.client.settings.patch({
          downloadLimit: 64 * 1024,
          network: {
            ...directNetwork,
            proxy: { ...credentials, host: "127.0.0.1", port: proxy.port, type: "socks5" },
            utp: true,
          },
        }),
      );
      expect(success(await download.client.host.get()).session.networkEffective?.utp).toBe(true);
      success(await download.client.torrents.file.post({ file: created.torrent, paused: "false" }));
      success(
        await download.client
          .torrents({ id: parsed.infoHash })
          .peers.post({ peer: `${family === 6 ? "[::1]" : hostname}:${seedPort}` }),
      );
      const { outgoing, incoming } = await waitFor(
        async () => {
          const [downloadHost, seedHost] = await Promise.all([
            download.client.torrents({ id: parsed.infoHash }).host.get(),
            seed.client.torrents({ id: parsed.infoHash }).host.get(),
          ]);
          return {
            incoming: success(seedHost).peerList,
            outgoing: success(downloadHost).peerList,
          };
        },
        (hosts) =>
          hosts.outgoing.some((item) => item.transport === "utpOutgoing" && item.ip === hostname) &&
          hosts.incoming.some((item) => item.transport === "utpIncoming"),
      );
      await waitFor(
        async () => success(await download.client.torrents({ id: parsed.infoHash }).get()),
        (torrent) => torrent.status === "seeding",
      );
      expectBytes(
        await download.client.torrents({ id: parsed.infoHash }).files({ index: "0" }).content.get(),
        bytes,
      );
      expect(
        outgoing.some((item) => item.transport === "utpOutgoing" && item.ip === hostname),
      ).toBe(true);
      expect(incoming.some((item) => item.transport === "utpIncoming")).toBe(true);
      expect(
        incoming
          .filter((item) => item.transport === "utpIncoming")
          .every((item) => proxy.relayPorts.includes(Number(item.address.split(":").at(-1)))),
      ).toBe(true);
      expect(
        proxy.requests.filter((request) => request.command === "udp" && request.port === seedPort)
          .length,
      ).toBeGreaterThan(3);
      expect(success(await download.client.health.get()).ready).toBe(true);
    },
  );
}

test("a SOCKS5 seed advertises its relay port and accepts a real tracker-discovered µTP peer", async () => {
  const credentials = { password: "incoming-utp-secret", username: "tofu-seed" };
  await using proxy = await udpProxy(credentials, { incomingPeers: true });
  await using tracker = await udpTracker(0);
  await using source = await application({ entry: "tests/helpers/servers/utp-only-server.ts" });
  const seed = await source.start();
  success(
    await seed.client.settings.patch({
      network: {
        ...directNetwork,
        proxy: { ...credentials, host: "127.0.0.1", port: proxy.port, type: "socks5" },
        utp: true,
      },
    }),
  );
  const bytes = randomBytes(512 * 1024);
  const path = join(source.downloadPath, "Incoming proxy transport.bin");
  await Bun.write(path, bytes);
  const created = success(
    await seed.client["torrent-creation"].post({
      comment: "",
      path,
      pieceSize: "16384",
      private: false,
      startSeeding: true,
      trackers: [tracker.url],
    }),
  );
  const parsed = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
  const latestAnnouncement = () =>
    tracker.requests.findLast(
      (request) =>
        request.action === "announce" &&
        request.infoHash === parsed.infoHash &&
        proxy.relayPorts.includes(request.announcedPort ?? 0),
    );
  await waitFor(
    async () => success(await seed.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  await waitFor(latestAnnouncement, (request) => request !== undefined && request.event !== 3);
  await using destination = await application({
    entry: "tests/helpers/servers/utp-only-server.ts",
  });
  const download = await destination.start();
  success(
    await download.client.settings.patch({
      downloadLimit: 128 * 1024,
      network: { ...directNetwork, utp: true },
    }),
  );
  // Verification and seeding use separate associations; a tracker returns the live port.
  const announcedPort = Number(latestAnnouncement()?.announcedPort);
  expect(announcedPort).toBeGreaterThan(0);
  tracker.state.peerPort = announcedPort;
  success(await download.client.torrents.file.post({ file: created.torrent, paused: "false" }));
  await waitFor(
    async () => {
      const [seedHost, downloadHost] = await Promise.all([
        seed.client.torrents({ id: parsed.infoHash }).host.get(),
        download.client.torrents({ id: parsed.infoHash }).host.get(),
      ]);
      return { incoming: success(seedHost).peerList, outgoing: success(downloadHost).peerList };
    },
    (hosts) =>
      hosts.incoming.some((item) => item.transport === "utpIncoming") &&
      hosts.outgoing.some(
        (item) => item.transport === "utpOutgoing" && item.address === `127.0.0.1:${announcedPort}`,
      ),
  );
  await waitFor(
    async () => success(await download.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await download.client.torrents({ id: parsed.infoHash }).files({ index: "0" }).content.get(),
    bytes,
  );
});

test.skipIf(!ipv6)(
  "IPv6 UDP trackers return real IPv6 peers and preserve interface binding after restart",
  async () => {
    await using source = await peer(128 * 1024, "IPv6 tracker.bin", { bindAddress: "::1" });
    const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
    const sourcePort = Number(endpoint?.split(":").at(-1));
    await using tracker = await udpTracker(sourcePort, "::1");
    await using app = await application();
    let server = await app.start();
    success(
      await server.client.settings.patch({ network: { ...directNetwork, bindAddress: "::1" } }),
    );
    expect(success(await server.client.host.get()).session.networkEffective?.udpTrackers).toBe(
      true,
    );
    success(
      await server.client.torrents.file.post({
        file: new File([new Uint8Array(source.torrentFile)], "ipv6-tracker.torrent"),
        paused: "false",
        trackers: tracker.url,
      }),
    );
    await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      (torrent) => torrent.status === "seeding",
    );
    expectBytes(
      await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
      source.bytes,
    );
    expect(tracker.requests.some((request) => request.infoHash === source.id)).toBe(true);
    expect(tracker.requests.every((request) => request.address === "::1")).toBe(true);
    const before = tracker.requests.length;
    await server.stop();
    server = await app.start();
    expect(success(await server.client.host.get()).session.networkEffective?.udpTrackers).toBe(
      true,
    );
    expect(success(await server.client.settings.get()).network?.bindAddress).toBe("::1");
    success(await server.client.torrents({ id: source.id }).announce.post());
    await waitFor(
      () => tracker.requests.length,
      (count) => count > before,
    );
    expect(tracker.requests.slice(before).every((request) => request.address === "::1")).toBe(true);
  },
);

test.skipIf(!ipv6)(
  "IPv6 DHT discovers a real IPv6 peer without a tracker or manual endpoint",
  async () => {
    await using node = await dhtNetwork(6);
    await using source = await peer(1024 * 1024, "IPv6 DHT.bin", { bindAddress: "::1" });
    const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
    const sourcePort = Number(endpoint?.split(":").at(-1));
    await node.publish(source.id, sourcePort);
    await using app = await application({ entry: "tests/helpers/servers/dht-server.ts" });
    const fixture = join(app.directory, "dht-fixture.json");
    await Bun.write(fixture, JSON.stringify({ nodes: {} }));
    let server = await app.start();
    let { client } = server;
    const listenPort = success(await client.host.get()).session.port;
    const reservation = await Bun.udpSocket({ hostname: "::1", port: 0 });
    const dhtPort = reservation.port;
    reservation.close();
    expect(dhtPort).not.toBe(listenPort);
    await Bun.write(fixture, JSON.stringify({ nodes: { 6: { host: "::1", port: node.port } } }));
    success(
      await client.settings.patch({
        downloadLimit: 256 * 1024,
        network: { ...directNetwork, bindAddress: "::1", dht: true, dhtPort, listenPort },
      }),
    );
    const host = success(await client.host.get());
    expect(host.session.networkEffective?.dht).toBe(true);
    expect(host.session.port).toBe(listenPort);
    success(
      await client.torrents.file.post({
        file: new File([new Uint8Array(source.torrentFile)], "ipv6-dht.torrent"),
        paused: "false",
      }),
    );
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).host.get()).peerList,
      (peers) => peers.some((item) => item.ip === "::1"),
    );
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      (torrent) => torrent.status === "seeding",
    );
    expectBytes(
      await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
      source.bytes,
    );
    expect(success(await client.torrents({ id: source.id }).host.get()).trackers).toHaveLength(0);
    expect(node.queries.some((query) => query.sourcePort === dhtPort)).toBe(true);
    const before = node.queries.length;
    await server.stop();
    server = await app.start();
    ({ client } = server);
    expect(success(await client.settings.get()).network?.dhtPort).toBe(dhtPort);
    expect(success(await client.host.get()).session.port).toBe(listenPort);
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      (torrent) => torrent.status === "seeding",
    );
    success(await client.torrents({ id: source.id }).announce.post());
    await waitFor(
      () => node.queries.slice(before),
      (queries) => queries.some((query) => query.sourcePort === dhtPort),
    );
    expect(node.errors).toHaveLength(0);
  },
);
