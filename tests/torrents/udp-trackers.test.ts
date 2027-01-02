import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { defaultTorrentNetwork } from "../../src/api/modules/torrents/helpers/network-model";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { udpProxy } from "../helpers/udp-proxy";
import { udpTracker } from "../helpers/udp-tracker";

const refusingServer = "tests/helpers/servers/held-selection-server.ts";

const localNetwork = {
  ...defaultTorrentNetwork,
  bindAddress: "127.0.0.1",
  dht: false,
  lsd: false,
  natPmp: false,
  natUpnp: false,
  utp: false,
};

test("a bound UDP tracker discovers a real peer and restores its source address after restart", async () => {
  await using source = await peer(128 * 1024);
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  const sourcePort = Number(endpoint?.split(":").at(-1));
  await using tracker = await udpTracker(sourcePort);
  await using app = await application();
  let server = await app.start();
  success(await server.client.settings.patch({ network: localNetwork }));
  expect(success(await server.client.host.get()).session.networkEffective?.udpTrackers).toBe(true);
  success(
    await server.client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "udp-bound.torrent"),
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
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).host.get()).trackers,
    (trackers) => trackers.some((row) => row.url === tracker.url && row.status === "working"),
  );
  expect(tracker.requests.some((request) => request.infoHash === source.id)).toBe(true);
  expect(tracker.requests.every((request) => request.address === "127.0.0.1")).toBe(true);
  await server.stop();
  const before = tracker.requests.length;
  server = await app.start();
  expect(success(await server.client.host.get()).session.networkEffective?.udpTrackers).toBe(true);
  expect(success(await server.client.settings.get()).network?.bindAddress).toBe("127.0.0.1");
  success(await server.client.torrents({ id: source.id }).announce.post());
  await waitFor(
    () => tracker.requests.length,
    (count) => count > before,
  );
  expect(tracker.requests.slice(before).every((request) => request.address === "127.0.0.1")).toBe(
    true,
  );
});

test("SOCKS5 UDP ignores forged replies and discovers exact file bytes through an authenticated relay", async () => {
  const credentials = { password: "udp-private-password", username: "tofu-udp" };
  await using proxy = await udpProxy(credentials);
  proxy.state.replies = "noise";
  await using source = await peer(128 * 1024);
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  const sourcePort = Number(endpoint?.split(":").at(-1));
  await using tracker = await udpTracker(sourcePort);
  const url = `udp://tracker.invalid:${tracker.port}/announce`;
  await using app = await application();
  const { client } = await app.start();
  const network = {
    ...localNetwork,
    proxy: { ...credentials, host: "127.0.0.1", port: proxy.port, type: "socks5" as const },
  };
  success(await client.settings.patch({ network }));
  expect(success(await client.host.get()).session.networkEffective).toMatchObject({
    dht: false,
    incoming: false,
    udpTrackers: true,
    utp: false,
  });
  expect(JSON.stringify(success(await client.host.get()))).not.toContain(credentials.password);
  success(
    await client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "udp-socks.torrent"),
      paused: "false",
      trackers: url,
    }),
  );
  await waitFor(
    () => tracker.requests.length,
    (count) => count > 0,
  );
  await Bun.sleep(300);
  expect(tracker.requests.every((request) => request.action === "connect")).toBe(true);
  expect(success(await client.torrents({ id: source.id }).get()).downloaded).toBe(0);
  expect(
    success(await client.torrents({ id: source.id }).host.get()).trackers.some(
      (row) => row.status === "working",
    ),
  ).toBe(false);
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).host.get()).trackers,
    (trackers) => trackers.some((row) => row.status === "error"),
  );
  proxy.state.replies = "valid";
  success(await client.torrents({ id: source.id }).announce.post());
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).host.get()).trackers,
    (trackers) => trackers.some((row) => row.url === url && row.status === "working"),
  );
  expect(proxy.requests.some((request) => request.command === "associate")).toBe(true);
  expect(
    proxy.requests.some(
      (request) => request.command === "udp" && request.host === "tracker.invalid",
    ),
  ).toBe(true);
  expect(
    proxy.requests.some((request) => request.command === "connect" && request.port === sourcePort),
  ).toBe(true);
  expect(tracker.requests.some((request) => request.infoHash === source.id)).toBe(true);
  expect(tracker.requests.every((request) => proxy.relayPorts.includes(request.port))).toBe(true);
  expect(success(await client.health.get()).ready).toBe(true);
});

test("SOCKS authentication and association loss never fall back to the directly reachable UDP tracker", async () => {
  const credentials = { password: "udp-secret", username: "tofu" };
  await using proxy = await udpProxy(credentials);
  await using source = await peer();
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  const sourcePort = Number(endpoint?.split(":").at(-1));
  await using tracker = await udpTracker(sourcePort);
  await using app = await application();
  const { client } = await app.start();
  const network = {
    ...localNetwork,
    proxy: { ...credentials, host: "127.0.0.1", port: proxy.port, type: "socks5" as const },
  };
  success(
    await client.settings.patch({
      network: { ...network, proxy: { ...network.proxy, password: "wrong-password" } },
    }),
  );
  success(
    await client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "udp-fail-closed.torrent"),
      paused: "false",
      trackers: tracker.url,
    }),
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).host.get()).trackers,
    (trackers) => trackers.some((row) => row.status === "error"),
  );
  expect(tracker.requests).toHaveLength(0);
  expect(success(await client.torrents({ id: source.id }).get()).downloaded).toBe(0);
  proxy.state.replies = "drop-announce";
  success(await client.settings.patch({ network }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => !["metadata", "checking"].includes(torrent.status),
  );
  success(await client.torrents({ id: source.id }).announce.post());
  await waitFor(
    () => tracker.requests,
    (requests) => requests.some((request) => request.action === "announce"),
  );
  expect(proxy.associations.size).toBeGreaterThan(0);
  expect(tracker.requests.every((request) => proxy.relayPorts.includes(request.port))).toBe(true);
  const before = tracker.requests.length;
  proxy.state.reject = true;
  proxy.disconnectAssociations();
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).host.get()).trackers,
    (trackers) => trackers.some((row) => row.status === "error"),
  );
  const attempts = proxy.state.associationAttempts;
  success(await client.torrents({ id: source.id }).announce.post());
  await waitFor(
    () => proxy.state.associationAttempts,
    (count) => count > attempts,
  );
  await Bun.sleep(250);
  expect(tracker.requests).toHaveLength(before);
  expect(success(await client.torrents({ id: source.id }).get()).downloaded).toBe(0);
  expect(success(await client.health.get()).ready).toBe(true);
  success(
    await client.settings.patch({
      network: { ...network, proxy: { ...network.proxy, password: "", type: "http" } },
    }),
  );
  expect(success(await client.host.get()).session.networkEffective?.udpTrackers).toBe(false);
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => !["metadata", "checking"].includes(torrent.status),
  );
  success(await client.torrents({ id: source.id }).announce.post());
  await Bun.sleep(250);
  expect(tracker.requests).toHaveLength(before);
});

test("replacing trackers on a live torrent announces to the new list without restarting the transfer", async () => {
  await using source = await peer(128 * 1024);
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  await using tracker = await udpTracker(Number(endpoint?.split(":").at(-1)));
  await using app = await application();
  const { client } = await app.start();
  success(await client.settings.patch({ network: localNetwork }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await client.torrents({ id: source.id }).trackers.put({ urls: [tracker.url] }));
  expect(success(await client.torrents({ id: source.id }).get()).status).toBe("seeding");
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).host.get()).trackers,
    (trackers) => trackers.some((row) => row.url === tracker.url && row.status === "working"),
  );
  expect(tracker.requests.some((request) => request.infoHash === source.id)).toBe(true);
  expect(success(await client.torrents({ id: source.id }).get()).status).toBe("seeding");
});

test("a torrent with more trackers than the engine accepts still downloads and accepts tracker edits", async () => {
  await using source = await peer(128 * 1024);
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  await using tracker = await udpTracker(Number(endpoint?.split(":").at(-1)));
  await using replacement = await udpTracker(Number(endpoint?.split(":").at(-1)));
  const unreachable = Array.from(
    { length: 21 },
    (_, index) => `udp://127.0.0.1:${index + 1}/announce`,
  );
  await using app = await application();
  const { client } = await app.start();
  success(await client.settings.patch({ network: localNetwork }));
  success(
    await client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "many-trackers.torrent"),
      paused: "false",
      trackers: [tracker.url, ...unreachable].join("\n"),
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
  expect(success(await client.torrents({ id: source.id }).host.get()).trackers).toHaveLength(22);
  success(
    await client
      .torrents({ id: source.id })
      .trackers.put({ urls: [replacement.url, ...unreachable] }),
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).host.get()).trackers,
    (trackers) => trackers.some((row) => row.url === replacement.url && row.status === "working"),
  );
});

test("a torrent the engine refuses reports its error without blocking other torrents or startup", async () => {
  await using refused = await peer(undefined, "Refused.mkv");
  await using healthy = await peer(undefined, "Healthy.mkv");
  await using app = await application({ entry: refusingServer });
  let server = await app.start();
  const refusal = join(app.directory, "state", "refused-start");
  success(await server.client.settings.patch({ network: localNetwork }));
  await Bun.write(refusal, "");
  success(
    await server.client.torrents.file.post({
      file: new File([new Uint8Array(refused.torrentFile)], "refused.torrent"),
      paused: "false",
      trackers: "udp://127.0.0.1:1/announce",
    }),
  );
  const failed = success(await server.client.torrents({ id: refused.id }).get());
  expect(failed.status).toBe("error");
  expect(failed.error).toContain("could not start this torrent");
  await rm(refusal);
  success(await server.client.torrents.post({ paused: false, source: healthy.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: healthy.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  await server.stop();
  await Bun.write(refusal, "");
  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toHaveLength(2);
  expect(success(await server.client.torrents({ id: refused.id }).get()).error).toContain(
    "could not start this torrent",
  );
  const endpoint = new URLSearchParams(refused.magnet.split("?")[1]).get("x.pe");
  await using tracker = await udpTracker(Number(endpoint?.split(":").at(-1)));
  await rm(refusal);
  success(await server.client.torrents({ id: refused.id }).trackers.put({ urls: [tracker.url] }));
  await waitFor(
    async () => success(await server.client.torrents({ id: refused.id }).get()),
    (torrent) => torrent.status === "seeding" && torrent.error === null,
  );
});

test("a refused torrent starts on resume once its trackers were replaced while paused", async () => {
  await using source = await peer();
  const endpoint = new URLSearchParams(source.magnet.split("?")[1]).get("x.pe");
  await using tracker = await udpTracker(Number(endpoint?.split(":").at(-1)));
  await using app = await application({ entry: refusingServer });
  const { client } = await app.start();
  const refusal = join(app.directory, "state", "refused-start");
  success(await client.settings.patch({ network: localNetwork }));
  await Bun.write(refusal, "");
  success(
    await client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "refused.torrent"),
      paused: "false",
      trackers: "udp://127.0.0.1:1/announce",
    }),
  );
  expect(success(await client.torrents({ id: source.id }).get()).status).toBe("error");
  success(await client.torrents({ id: source.id }).pause.post());
  await rm(refusal);
  success(await client.torrents({ id: source.id }).trackers.put({ urls: [tracker.url] }));
  success(await client.torrents({ id: source.id }).resume.post());
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding" && torrent.error === null,
  );
});
