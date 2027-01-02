import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { defaultTorrentNetwork } from "../../src/api/modules/torrents/helpers/network-model";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { idlePeer } from "../helpers/idle-peer";
import {
  interruptedTracker,
  torrentHttpSource,
  torrentHttpTransports,
  torrentPortOpen,
  torrentProxy,
} from "../helpers/network-proxy";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { stalledConnectProxy } from "../helpers/stalled-connect-proxy";
import { tlsFinSource } from "../helpers/tls-fin-source";

const localNetwork = {
  ...defaultTorrentNetwork,
  dht: false,
  lsd: false,
  natPmp: false,
  natUpnp: false,
};
const desktopDirectory = join(import.meta.dir, "../../.furin/electrobun/build");
const desktopBinary = existsSync(desktopDirectory)
  ? [...new Bun.Glob("dev-*/**/bun{,.exe}").scanSync({ cwd: desktopDirectory })][0]
  : undefined;
const desktopRuntime = desktopBinary ? join(desktopDirectory, desktopBinary) : undefined;

test("TLS metadata responses ending with a raw FIN keep the torrent worker available", async () => {
  await using source = await peer();
  await using app = await application({ runtime: desktopRuntime });
  let server = await app.start();
  success(await server.client.connections.certificate.post());
  await server.stop();
  const certificates = join(app.directory, "state/tls");
  await using upstream = await tlsFinSource(certificates, source.torrentFile);
  using trust = new DisposableStack();
  const previous = process.env.NODE_EXTRA_CA_CERTS;
  trust.defer(() => {
    if (previous === undefined) {
      delete process.env.NODE_EXTRA_CA_CERTS;
    } else {
      process.env.NODE_EXTRA_CA_CERTS = previous;
    }
  });
  process.env.NODE_EXTRA_CA_CERTS = join(certificates, "ca.pem");
  server = await app.start();
  trust.dispose();
  const added = success(await server.client.torrents.post({ paused: false, source: upstream.url }));
  expect(added.id).toBe(source.id);
  await waitFor(
    () => upstream.state.finished,
    (finished) => finished > 0,
  );
  const endpoint = new URL(source.magnet).searchParams.get("x.pe");
  if (!endpoint) {
    throw new Error("The source peer did not provide its address");
  }
  success(await server.client.torrents({ id: source.id }).peers.post({ peer: endpoint }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  expect(success(await server.client.health.get()).ready).toBe(true);
  expect(success(await server.client.state.get()).torrents).toHaveLength(1);
  expect(upstream.state.requests).toBe(1);
});

test("shutdown cancels a pending HTTPS proxy handshake and releases its connection", async () => {
  await using proxy = await stalledConnectProxy();
  await using app = await application();
  const server = await app.start();
  success(
    await server.client.settings.patch({
      network: {
        ...localNetwork,
        proxy: { host: "127.0.0.1", password: "", port: proxy.port, type: "http", username: "" },
      },
    }),
  );
  const request = Promise.allSettled([
    server.client.torrents.post({
      paused: false,
      source: "https://source.invalid/source.torrent",
    }),
  ]);
  await waitFor(
    () => proxy.state.requests,
    (requests) => requests.includes("CONNECT source.invalid:443 HTTP/1.1"),
  );
  expect(proxy.state.connections).toBe(1);
  await server.stop();
  await waitFor(
    () => proxy.state.connections,
    (connections) => connections === 0,
  );
  const [outcome] = await request;
  if (outcome?.status === "fulfilled") {
    expect(outcome.value.error).not.toBeNull();
  } else {
    expect(outcome?.reason).toBeInstanceOf(Error);
  }
});

test("interrupted tracker bodies report an error while the torrent worker keeps transferring", async () => {
  await using source = await peer();
  await using tracker = await interruptedTracker();
  await using app = await application();
  const { client } = await app.start();
  success(
    await client.torrents.post({ paused: false, source: source.magnet, trackers: [tracker.url] }),
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).host.get()).trackers,
    (trackers) => trackers.some((item) => item.url === tracker.url && item.status === "error"),
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expect(tracker.state.requests).toBeGreaterThan(0);
  expectBytes(
    await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  expect(success(await client.health.get()).ready).toBe(true);
});

test("required peer encryption rejects plaintext and admits encrypted real transfers", async () => {
  await using source = await peer();
  await using seed = await application();
  const owner = await seed.start();
  success(await owner.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await owner.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(
    await owner.client.settings.patch({ network: { ...localNetwork, encryption: "required" } }),
  );
  await waitFor(
    async () => success(await owner.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const {
    session: { port },
  } = success(await owner.client.host.get());
  await using download = await application();
  const { client } = await download.start();
  success(await client.settings.patch({ network: { ...localNetwork, encryption: "disabled" } }));
  success(
    await client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "encrypted.torrent"),
      paused: "false",
    }),
  );
  success(await client.torrents({ id: source.id }).peers.post({ peer: `127.0.0.1:${port}` }));
  await Bun.sleep(500);
  expect(success(await client.torrents({ id: source.id }).get()).downloaded).toBe(0);
  expect(success(await owner.client.torrents({ id: source.id }).get()).ratio).toBe(0);
  success(await client.settings.patch({ network: { ...localNetwork, encryption: "required" } }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
});

test("magnet exact sources never reach a local address", async () => {
  await using source = await peer();
  using local = torrentHttpSource(source.torrentFile);
  await using app = await application();
  const { client } = await app.start();
  const hints = ["127.0.0.1", "localhost", "[::ffff:127.0.0.1]"].map(
    (host) => `&xs=${encodeURIComponent(`http://${host}:${local.port}/${source.id}.torrent`)}`,
  );
  success(await client.settings.patch({ network: localNetwork }));
  success(
    await client.torrents.post({ paused: false, source: `${source.magnet}${hints.join("")}` }),
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  expect(local.requests).toEqual([]);
});

for (const type of ["http", "socks5"] as const) {
  test(`${type} proxy protects tracker, magnet xs redirects and webseed requests`, async () => {
    await using source = await peer();
    using upstream = await torrentHttpTransports(source);
    await using proxy = await torrentProxy(type);
    await using app = await application();
    const { client } = await app.start();
    success(
      await client.settings.patch({
        network: {
          ...localNetwork,
          proxy: { host: "127.0.0.1", password: "", port: proxy.port, type, username: "" },
        },
      }),
    );
    success(await client.torrents.post({ paused: false, source: upstream.magnet }));
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      (torrent) => torrent.status === "seeding",
    );
    expectBytes(
      await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
      source.bytes,
    );
    for (const host of [
      "source.invalid",
      "metadata.invalid",
      "tracker.invalid",
      "webseed.invalid",
    ]) {
      expect(proxy.requests.some((request) => request.host === host)).toBe(true);
    }
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).host.get()).trackers,
      (trackers) => trackers.some((tracker) => tracker.status === "working"),
    );
    success(await client.torrents({ id: source.id }).delete({ deleteFiles: true }));
    proxy.state.reject = true;
    const before = upstream.requests.length;
    const attempts = proxy.requests.length;
    success(await client.torrents.post({ paused: false, source: upstream.directMagnet }));
    await waitFor(
      () => proxy.requests.slice(attempts).map((request) => request.host),
      (hosts) => hosts.includes("127.0.0.1") && hosts.includes("source.invalid"),
    );
    await Bun.sleep(250);
    expect(upstream.requests.length).toBe(before);
    expect(success(await client.torrents({ id: source.id }).get()).downloaded ?? 0).toBe(0);
  });
  test(`${type} proxy routes torrent metadata and real peers, persists credentials privately and fails closed`, async () => {
    const credentials = { password: "private-proxy-test-password", username: "tofu" };
    await using proxy = await torrentProxy(type, credentials);
    await using source = await peer(128 * 1024);
    using metadata = torrentHttpSource(source.torrentFile);
    await using app = await application();
    let server = await app.start();
    const network = {
      ...localNetwork,
      proxy: { ...credentials, host: "127.0.0.1", port: proxy.port, type },
    };
    const saved = success(await server.client.settings.patch({ network }));
    expect(saved.network?.proxy.password).toBe("");
    expect(saved.networkHasProxyPassword).toBe(true);
    expect(JSON.stringify(success(await server.client.host.get()))).not.toContain(
      credentials.password,
    );
    success(
      await server.client.settings.patch({
        network: { ...network, proxy: { ...network.proxy, password: "" } },
      }),
    );
    const invalid = await server.client.settings.patch({
      network: { ...network, bindInterface: "tofu-missing-interface" },
    });
    expect(invalid.status).toBe(400);
    expect(success(await server.client.settings.get()).network?.proxy.type).toBe(type);
    await server.stop();
    server = await app.start();
    const restored = success(await server.client.settings.get());
    expect(restored.network?.proxy.password).toBe("");
    expect(restored.networkHasProxyPassword).toBe(true);
    expect(success(await server.client.host.get()).session.networkEffective).toMatchObject({
      dht: false,
      incoming: false,
      lsd: false,
      natPmp: false,
      natUpnp: false,
      udpTrackers: type === "socks5",
      // uTP is on by default and SOCKS5 carries it through its UDP association.
      utp: type === "socks5",
      webRtc: false,
    });
    if (type === "socks5") {
      success(
        await server.client.settings.patch({
          network: { ...network, proxy: { ...network.proxy, password: "incorrect-password" } },
        }),
      );
      const denied = await server.client.torrents.post({
        paused: true,
        source: `http://fixture.invalid:${metadata.port}/source.torrent`,
      });
      expect(denied.error).not.toBeNull();
      expect(proxy.requests).toHaveLength(0);
      expect(success(await server.client.state.get()).torrents).toHaveLength(0);
      success(await server.client.settings.patch({ network }));
    }
    success(
      await server.client.torrents.post({
        paused: false,
        source: `http://fixture.invalid:${metadata.port}/source.torrent`,
      }),
    );
    const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
    if (!endpoint) {
      throw new Error("The source peer did not provide its address");
    }
    success(await server.client.torrents({ id: source.id }).peers.post({ peer: endpoint }));
    await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      (torrent) => torrent.status === "seeding",
    );
    expectBytes(
      await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
      source.bytes,
    );
    expect(
      proxy.requests.some(
        (request) => request.host === "fixture.invalid" && request.port === metadata.port,
      ),
    ).toBe(true);
    expect(
      proxy.requests.some((request) => request.port === Number(endpoint.split(":").at(-1))),
    ).toBe(true);
    success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: true }));
    if (type === "socks5") {
      for (const [host, encoded] of [
        ["[::1]", "0:0:0:0:0:0:0:1"],
        ["[::ffff:127.0.0.1]", "0:0:0:0:0:ffff:7f00:1"],
      ]) {
        success(
          // biome-ignore lint/performance/noAwaitInLoops: Each import must be removed before importing the same infohash again.
          await server.client.torrents.post({
            paused: true,
            source: `http://${host}:${metadata.port}/source.torrent`,
          }),
        );
        expect(
          proxy.requests.some(
            (request) => request.host === encoded && request.port === metadata.port,
          ),
        ).toBe(true);
        success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: false }));
      }
    }
    proxy.state.reject = true;
    const refused = await server.client.torrents.post({
      paused: true,
      source: `http://127.0.0.1:${metadata.port}/source.torrent`,
    });
    expect(refused.error).not.toBeNull();
    expect(success(await server.client.state.get()).torrents).toHaveLength(0);
    success(
      await server.client.torrents.file.post({
        file: new File([new Uint8Array(source.torrentFile)], "source.torrent"),
        paused: "false",
      }),
    );
    const attempts = proxy.requests.length;
    success(await server.client.torrents({ id: source.id }).peers.post({ peer: endpoint }));
    await waitFor(
      () => proxy.requests.length,
      (count) => count > attempts,
    );
    await Bun.sleep(300);
    expect(success(await server.client.torrents({ id: source.id }).get()).downloaded).toBe(0);
    success(
      await server.client.settings.patch({
        clearProxyPassword: true,
        network: { ...network, proxy: { ...network.proxy, password: "" } },
      }),
    );
    expect(success(await server.client.settings.get()).networkHasProxyPassword).toBe(false);
  });
}

test("torrent bandwidth, live IP bans and transfer choices survive restart and prevent incomplete super-seeding", async () => {
  await using source = await peer(1024 * 1024);
  await using app = await application();
  let server = await app.start();
  success(await server.client.settings.patch({ network: localNetwork }));
  success(
    await server.client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "source.torrent"),
      paused: "true",
    }),
  );
  success(
    await server.client.torrents({ id: source.id }).options.patch({
      downloadLimit: 64 * 1024,
      firstLastPriority: true,
      strategy: "rarest",
      uploadLimit: 32 * 1024,
    }),
  );
  expect(
    (await server.client.torrents({ id: source.id }).options.patch({ superSeeding: true })).status,
  ).toBe(409);
  success(await server.client.torrents({ id: source.id }).resume.post());
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  if (!endpoint) {
    throw new Error("The source peer did not provide its address");
  }
  // The download limit keeps the transfer running long enough to ban its peer mid-transfer.
  success(await server.client.torrents({ id: source.id }).peers.post({ peer: endpoint }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) > 0,
  );
  expect(
    (await server.client.torrents({ id: source.id }).ban.post({ address: "invalid-address" }))
      .status,
  ).toBe(400);
  const {
    session: { port },
  } = success(await server.client.host.get());
  await using incoming = await idlePeer(source.torrentFile, `127.0.0.1:${port}`);
  success(await server.client.torrents({ id: source.id }).ban.post({ address: "127.0.0.1" }));
  const stopped = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.peers === 0,
  );
  await Bun.sleep(300);
  expect(incoming.state.connected).toBe(false);
  expect(incoming.state.error).toBeNull();
  expect(success(await server.client.torrents({ id: source.id }).get()).downloaded).toBe(
    stopped.downloaded,
  );
  await server.stop();
  server = await app.start();
  const restored = success(await server.client.torrents({ id: source.id }).get());
  expect(restored.downloadLimit).toBe(64 * 1024);
  expect(restored.uploadLimit).toBe(32 * 1024);
  expect(restored.strategy).toBe("rarest");
  expect(restored.firstLastPriority).toBe(true);
  expect(success(await server.client.settings.get()).network?.blocklist).toContain("127.0.0.1");
  success(await server.client.settings.patch({ network: localNetwork }));
  success(await server.client.torrents({ id: source.id }).options.patch({ downloadLimit: -1 }));
  // The original manual peer is persisted and reconnects after its ban is removed.
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  success(await server.client.torrents({ id: source.id }).options.patch({ superSeeding: true }));
  expect(success(await server.client.torrents({ id: source.id }).get()).superSeeding).toBe(true);
});

test("super-seeding distributes a created torrent through two real peers without uploading it twice", async () => {
  await using seed = await application();
  const owner = await seed.start();
  success(await owner.client.settings.patch({ network: localNetwork }));
  const bytes = randomBytes(512 * 1024);
  const path = join(seed.downloadPath, "Super-seeded.bin");
  await Bun.write(path, bytes);
  const created = success(
    await owner.client["torrent-creation"].post({
      comment: "",
      path,
      pieceSize: "16384",
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const metadata = new Uint8Array(await created.torrent.arrayBuffer());
  const parsed = await parseTorrent(metadata);
  await waitFor(
    async () => success(await owner.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(
    await owner.client.torrents({ id: parsed.infoHash }).options.patch({ superSeeding: true }),
  );
  await using first = await application();
  await using second = await application();
  const [firstServer, secondServer] = await Promise.all([first.start(), second.start()]);
  success(await firstServer.client.settings.patch({ network: localNetwork }));
  success(await secondServer.client.settings.patch({ network: localNetwork }));
  success(
    await firstServer.client.torrents.file.post({
      file: created.torrent,
      paused: "false",
    }),
  );
  success(
    await secondServer.client.torrents.file.post({
      file: created.torrent,
      paused: "false",
    }),
  );
  const seedPort = success(await owner.client.host.get()).session.port;
  const firstPort = success(await firstServer.client.host.get()).session.port;
  const secondPort = success(await secondServer.client.host.get()).session.port;
  success(
    await firstServer.client
      .torrents({ id: parsed.infoHash })
      .peers.post({ peer: `127.0.0.1:${secondPort}` }),
  );
  success(
    await secondServer.client
      .torrents({ id: parsed.infoHash })
      .peers.post({ peer: `127.0.0.1:${firstPort}` }),
  );
  success(
    await firstServer.client
      .torrents({ id: parsed.infoHash })
      .peers.post({ peer: `127.0.0.1:${seedPort}` }),
  );
  success(
    await secondServer.client
      .torrents({ id: parsed.infoHash })
      .peers.post({ peer: `127.0.0.1:${seedPort}` }),
  );
  await waitFor(
    async () => success(await firstServer.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  await waitFor(
    async () => success(await secondServer.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await firstServer.client.torrents({ id: parsed.infoHash }).files({ index: "0" }).content.get(),
    bytes,
  );
  expectBytes(
    await secondServer.client.torrents({ id: parsed.infoHash }).files({ index: "0" }).content.get(),
    bytes,
  );
  expect(success(await owner.client.torrents({ id: parsed.infoHash }).get()).uploaded).toBeLessThan(
    bytes.length * 1.5,
  );
});

test("lost and unavailable saved interfaces stop torrent networking while preserving recovery and pause choices", async () => {
  await using source = await peer(1024 * 1024, "Bound transfer.mkv");
  await using paused = await peer(undefined, "Paused transfer.mkv");
  await using app = await application({ entry: "tests/helpers/servers/binding-server.ts" });
  let server = await app.start();
  const network = { ...localNetwork, bindInterface: "tofu-test-interface" };
  success(await server.client.settings.patch({ network }));
  success(await server.client.torrents.post({ paused: true, source: source.magnet }));
  success(
    await server.client.torrents({ id: source.id }).options.patch({ downloadLimit: 64 * 1024 }),
  );
  success(await server.client.torrents({ id: source.id }).resume.post());
  success(await server.client.torrents.post({ paused: true, source: paused.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) > 0,
  );
  const {
    session: { port },
  } = success(await server.client.host.get());
  expect(await torrentPortOpen(port)).toBe(true);
  const unavailable = join(app.directory, "state", "binding-unavailable");
  await Bun.write(unavailable, "unavailable");
  const stopped = await waitFor(
    async () => success(await server.client.host.get()),
    (host) => host.session.networkError !== null && host.session.port === 0,
  );
  expect(stopped.session.networkEffective).toBeNull();
  expect(await torrentPortOpen(port)).toBe(false);
  expect(success(await server.client.torrents({ id: source.id }).get()).status).not.toBe("paused");
  expect(success(await server.client.torrents({ id: paused.id }).get()).status).toBe("paused");
  await server.stop();
  server = await app.start();
  const offline = success(await server.client.host.get());
  expect(offline.session.networkError).not.toBeNull();
  expect(offline.session.port).toBe(0);
  expect(offline.session.networkEffective).toBeNull();
  expect(success(await server.client.torrents({ id: paused.id }).get()).status).toBe("paused");
  expect((await server.client.torrents({ id: source.id }).verify.post()).status).toBe(409);
  await rm(unavailable);
  success(await server.client.torrents({ id: source.id }).options.patch({ downloadLimit: -1 }));
  success(await server.client.settings.patch({ network }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const recovered = success(await server.client.host.get());
  expect(recovered.session.networkError).toBeNull();
  expect(recovered.session.port).toBeGreaterThan(0);
  expect(success(await server.client.torrents({ id: paused.id }).get()).status).toBe("paused");
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
});
