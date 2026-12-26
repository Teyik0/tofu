// biome-ignore-all lint/suspicious/noArrayIndexKey: piece-map bins and peer slots have fixed positions and no component state.
import type {
  LibraryTorrentDetail,
  TorrentHostDetail,
} from "../../api/modules/torrents/helpers/projection";
import { ratio, speed } from "../format";

// Finer than the 100-bin piece map: small cells read as texture behind the progress figure.
const MOSAIC_CELLS = 320;
// Peers beyond this count would only add noise to the map.
const MAP_PEERS = 24;
const GOLDEN_ANGLE = 2.399_963;

/** The torrent's piece map as a mosaic: each cell is one bin, filled as its pieces complete. */
export function PieceMosaic({ torrent }: { torrent: LibraryTorrentDetail }) {
  const active = torrent.status === "downloading";
  return (
    <div
      aria-label={`${torrent.verifiedPieces ?? "—"} verified pieces out of ${torrent.pieces}`}
      className="absolute inset-0 grid grid-cols-40 content-start gap-[2px] [mask-image:linear-gradient(180deg,#000_0%,#0006_45%,transparent_90%)] p-[3px] opacity-85"
      role="img"
    >
      {Array.from({ length: MOSAIC_CELLS }, (_, index) => {
        // The map has at most 100 bins; each bin stretches over the cells that sample it.
        const value = torrent.pieceMap.length
          ? (torrent.pieceMap[Math.floor((index * torrent.pieceMap.length) / MOSAIC_CELLS)] ?? 0)
          : 0;
        return (
          <i
            className={
              value > 0 && value < 1 && active
                ? "aspect-square rounded-[2px] motion-safe:animate-pulse"
                : "aspect-square rounded-[2px]"
            }
            key={index}
            style={{
              background:
                value === 0
                  ? "var(--piece-none)"
                  : value < 1 && active
                    ? "var(--status)"
                    : `color-mix(in srgb, var(--status) ${Math.round(20 + value * 25)}%, var(--piece-none))`,
            }}
          />
        );
      })}
    </div>
  );
}

/** Connected peers around this client: faster peers sit closer, larger and with thicker links. */
export function SwarmMap({
  torrent,
  host,
}: {
  torrent: LibraryTorrentDetail;
  host: TorrentHostDetail | null;
}) {
  // Peer details reach administrators only; other viewers see anonymous connections.
  const peers = (
    host?.peerList.map((peer) => ({
      label: peer.client,
      rate: peer.downloadSpeed + peer.uploadSpeed,
    })) ?? Array.from({ length: torrent.peers }, () => ({ label: "", rate: 0 }))
  ).slice(0, MAP_PEERS);
  const fastest = Math.max(1, ...peers.map((peer) => peer.rate));
  const labelled = new Set(
    peers
      .map((peer, index) => ({ index, rate: peer.rate }))
      .filter((peer) => peer.rate > 0 && peers[peer.index]?.label)
      .sort((left, right) => right.rate - left.rate)
      .slice(0, 3)
      .map((peer) => peer.index),
  );
  const nodes = peers.map((peer, index) => {
    const share = peer.rate / fastest;
    const reach = peer.rate > 0 ? 0.45 + 0.5 * (1 - share) : 1;
    const angle = index * GOLDEN_ANGLE - Math.PI / 4;
    return {
      ...peer,
      share,
      x: 180 + Math.cos(angle) * 150 * reach,
      y: 75 + Math.sin(angle) * 58 * reach,
    };
  });
  return (
    <div className="relative h-[150px] shrink-0 overflow-hidden rounded-xl border border-(--line) bg-(--background) bg-[radial-gradient(circle_at_50%_50%,color-mix(in_srgb,var(--chart-download)_10%,transparent),transparent_62%)]">
      <svg
        aria-label={`${torrent.peers} connected peer${torrent.peers === 1 ? "" : "s"}`}
        className="absolute inset-0 size-full"
        role="img"
        viewBox="0 0 360 150"
      >
        {nodes.map((node, index) => (
          <line
            key={`link-${index}`}
            stroke={node.rate > 0 ? "var(--chart-download)" : "var(--muted-foreground)"}
            strokeDasharray={node.rate > 0 ? undefined : "2 3"}
            strokeOpacity={node.rate > 0 ? 0.35 + node.share * 0.5 : 0.35}
            strokeWidth={node.rate > 0 ? 0.6 + node.share * 2.6 : 0.6}
            x1={180}
            x2={node.x}
            y1={75}
            y2={node.y}
          />
        ))}
        {nodes.map((node, index) => (
          <circle
            cx={node.x}
            cy={node.y}
            fill={node.rate > 0 ? "var(--chart-download)" : "var(--muted-foreground)"}
            key={`peer-${index}`}
            r={node.rate > 0 ? 2.5 + node.share * 3.5 : 2.5}
          />
        ))}
        {nodes.map((node, index) =>
          labelled.has(index) ? (
            <text
              className="fill-muted-foreground font-(family-name:--mono) text-[9px]"
              dominantBaseline="middle"
              key={`label-${index}`}
              textAnchor={node.x > 180 ? "end" : "start"}
              x={node.x > 180 ? Math.min(node.x + 30, 352) : Math.max(node.x - 30, 8)}
              y={node.y < 75 ? node.y - 10 : node.y + 11}
            >
              {node.label.length > 14 ? `${node.label.slice(0, 13)}…` : node.label} ·{" "}
              {speed(node.rate)}
            </text>
          ) : null,
        )}
        <circle
          cx={180}
          cy={75}
          fill="none"
          r={18}
          stroke="var(--chart-download)"
          strokeOpacity={0.25}
        />
        <circle
          cx={180}
          cy={75}
          fill="var(--panel)"
          r={9}
          stroke="var(--chart-download)"
          strokeWidth={2}
        />
      </svg>
      <div className="text-muted-foreground pointer-events-none absolute top-2.5 left-3 text-[10px] tracking-[0.08em] uppercase">
        Swarm
        <b className="mt-0.5 block text-[17px] font-semibold tracking-[-0.02em] text-(--inbound) normal-case tabular-nums">
          ↓ {speed(torrent.downloadSpeed)}
        </b>
        <span className="block text-[11px] tracking-normal normal-case tabular-nums">
          ↑ {speed(torrent.uploadSpeed)} · ratio {ratio(torrent.ratio)}
        </span>
      </div>
      <span className="text-muted-foreground pointer-events-none absolute bottom-2 left-3 font-(family-name:--mono) text-[10px] tabular-nums">
        {torrent.peers} peer{torrent.peers === 1 ? "" : "s"} · {torrent.seeds} seed
        {torrent.seeds === 1 ? "" : "s"}
        {host
          ? ` · ${host.trackers.filter((tracker) => tracker.status === "working").length}/${host.trackers.length} trackers`
          : ""}
      </span>
    </div>
  );
}
