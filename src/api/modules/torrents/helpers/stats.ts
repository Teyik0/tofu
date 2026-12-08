// biome-ignore-all lint/suspicious/noUnnecessaryConditions: Torrent lifecycle fields change when native alerts are processed.
import type { NativeTorrent, TrackerEvent } from "./native";
import type { PeerStats, TrackerStats } from "./types";

export function watchTrackers(torrent: NativeTorrent, rows: TrackerStats[]) {
  const updated = (event: TrackerEvent) => {
    const row = rows.find((item) => item.url === event.url);
    if (!row) {
      return;
    }
    if (event.type === "trackerError") {
      row.status = "error";
      row.message = event.message ?? "The tracker request failed";
      return;
    }
    row.status = "working";
    row.message = null;
    row.lastAnnounce = Date.now();
    row.seeds = event.complete !== undefined && event.complete >= 0 ? event.complete : null;
    row.leeches = event.incomplete !== undefined && event.incomplete >= 0 ? event.incomplete : null;
    row.interval = event.interval ?? null;
  };
  for (const row of rows) {
    row.status = "announcing";
  }
  torrent.on("tracker", updated);
  return () => torrent.removeListener("tracker", updated);
}

export function peers(torrent: NativeTorrent): PeerStats[] {
  return torrent.peers.map((peer) => ({
    address:
      peer.transport === "webrtc"
        ? "WebRTC"
        : `${peer.address.includes(":") ? `[${peer.address}]` : peer.address}:${peer.port}`,
    client: peer.client || "Unknown",
    downloaded: peer.downloaded,
    downloadSpeed: peer.downloadSpeed,
    flags: `${peer.amInterested ? "I" : ""}${peer.peerInterested ? "i" : ""}${peer.amChoking ? "C" : ""}${peer.peerChoking ? "c" : ""}`,
    id: peer.id,
    ip: peer.transport === "webrtc" ? null : peer.address || null,
    progress: peer.progress,
    transport: peer.transport,
    uploaded: peer.uploaded,
    uploadSpeed: peer.uploadSpeed,
  }));
}
