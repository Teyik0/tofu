// biome-ignore-all lint/suspicious/noArrayIndexKey: piece-map bins have fixed positions and no component state.
import type { LibraryTorrentDetail } from "../../api/modules/torrents/helpers/projection";

export function PieceStrip({ torrent }: { torrent: LibraryTorrentDetail }) {
  return (
    <div
      aria-label={`${torrent.verifiedPieces ?? "—"} verified pieces out of ${torrent.pieces}`}
      className="flex h-2.5 gap-px overflow-hidden rounded-[4px] data-[empty=true]:bg-(--piece-none)"
      data-empty={torrent.pieceMap.length === 0}
      role="img"
    >
      {torrent.pieceMap.map((value, index) => (
        <i
          className="flex-1"
          key={index}
          style={{
            background: `color-mix(in srgb, var(--status) ${Math.round(value * 100)}%, var(--piece-none))`,
          }}
        />
      ))}
    </div>
  );
}
