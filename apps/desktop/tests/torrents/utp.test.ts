import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { defaultTorrentNetwork } from "../../src/api/modules/torrents/helpers/network-model";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";

test("µTP transfers real files in both roles with TCP refused and restores its bound listener after restart", async () => {
  const network = {
    ...defaultTorrentNetwork,
    bindAddress: "127.0.0.1",
    dht: false,
    lsd: false,
    natPmp: false,
    natUpnp: false,
    utp: true,
  };
  await using source = await application({ entry: "tests/helpers/servers/utp-only-server.ts" });
  const seed = await source.start();
  success(await seed.client.settings.patch({ network }));
  expect(success(await seed.client.host.get()).session.networkEffective?.utp).toBe(true);
  const bytes = randomBytes(512 * 1024);
  const path = join(source.downloadPath, "Micro transport.bin");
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
  const metadata = new Uint8Array(await created.torrent.arrayBuffer());
  const parsed = await parseTorrent(metadata);
  await waitFor(
    async () => success(await seed.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  await using destination = await application({
    entry: "tests/helpers/servers/utp-only-server.ts",
  });
  let download = await destination.start();
  success(await download.client.settings.patch({ downloadLimit: 128 * 1024, network }));
  const {
    session: { port },
  } = success(await download.client.host.get());
  const configured = { ...network, listenPort: port };
  success(await download.client.settings.patch({ network: configured }));
  success(
    await download.client.torrents.file.post({
      file: created.torrent,
      paused: "false",
    }),
  );
  const {
    session: { port: seedPort },
  } = success(await seed.client.host.get());
  success(
    await download.client
      .torrents({ id: parsed.infoHash })
      .peers.post({ peer: `127.0.0.1:${seedPort}` }),
  );
  const { outgoing, incoming } = await waitFor(
    async () => {
      const [downloadHost, seedHost] = await Promise.all([
        download.client.torrents({ id: parsed.infoHash }).host.get(),
        seed.client.torrents({ id: parsed.infoHash }).host.get(),
      ]);
      return { incoming: success(seedHost), outgoing: success(downloadHost) };
    },
    (hosts) =>
      hosts.outgoing.peerList.some((peer) => peer.transport === "utpOutgoing") &&
      hosts.incoming.peerList.some((peer) => peer.transport === "utpIncoming"),
  );
  await waitFor(
    async () => success(await download.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await download.client.torrents({ id: parsed.infoHash }).files({ index: "0" }).content.get(),
    bytes,
  );
  expect(outgoing.peerList.some((peer) => peer.transport === "utpOutgoing")).toBe(true);
  expect(incoming.peerList.some((peer) => peer.transport === "utpIncoming")).toBe(true);
  expect(outgoing.peerList.every((peer) => peer.address.startsWith("127.0.0.1:"))).toBe(true);
  await download.stop();
  download = await destination.start();
  const restored = success(await download.client.host.get());
  expect(restored.session.networkError).toBeNull();
  expect(restored.session.networkEffective?.utp).toBe(true);
  expect(restored.session.port).toBe(port);
  expect(restored.settings.network?.bindAddress).toBe("127.0.0.1");
  expectBytes(
    await download.client.torrents({ id: parsed.infoHash }).files({ index: "0" }).content.get(),
    bytes,
  );
  // Three server lifecycles, a rate-limited transfer and three 15 s waits: report the stuck wait.
}, 60_000);
