import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { defaultTorrentNetwork } from "../../src/api/modules/torrents/helpers/network-model";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { rtcTracker } from "../helpers/rtc-tracker";

const network = {
  ...defaultTorrentNetwork,
  bindAddress: "",
  dht: false,
  lsd: false,
  natPmp: false,
  natUpnp: false,
  utp: false,
};

test("a WebSocket tracker brokers a real WebRTC transfer without STUN or TCP peer dialing", async () => {
  await using tracker = await rtcTracker();
  await using source = await application({ entry: "tests/helpers/servers/rtc-server.ts" });
  const seed = await source.start();
  success(await seed.client.settings.patch({ network }));
  const bytes = randomBytes(512 * 1024);
  const path = join(source.downloadPath, "WebRTC transfer.bin");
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
  await using destination = await application({ entry: "tests/helpers/servers/rtc-server.ts" });
  const download = await destination.start();
  success(await download.client.settings.patch({ downloadLimit: 128 * 1024, network }));
  expect(success(await download.client.host.get()).session.networkEffective?.webRtc).toBe(true);
  success(await download.client.torrents.file.post({ file: created.torrent, paused: "false" }));
  await waitFor(
    async () => {
      const [seedHost, downloadHost] = await Promise.all([
        seed.client.torrents({ id: parsed.infoHash }).host.get(),
        download.client.torrents({ id: parsed.infoHash }).host.get(),
      ]);
      return { download: success(downloadHost).peerList, seed: success(seedHost).peerList };
    },
    (hosts) =>
      hosts.seed.some((peer) => peer.transport === "webrtc") &&
      hosts.download.some((peer) => peer.transport === "webrtc"),
  );
  await waitFor(
    async () => success(await download.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await download.client.torrents({ id: parsed.infoHash }).files({ index: "0" }).content.get(),
    bytes,
  );
  expect(tracker.errors).toHaveLength(0);
});
