import type { LibraryTorrent } from "../../api/modules/torrents/helpers/projection";
import { torrentCount } from "../../lib/bulk-report";

const LISTED = 6;

export function TorrentNames({
  kept = [],
  torrents,
}: {
  kept?: LibraryTorrent[];
  torrents: LibraryTorrent[];
}) {
  const hidden = torrents.length - LISTED;
  return (
    <ul
      aria-label="Selected torrents"
      className="m-0 flex list-none flex-col gap-1 rounded-lg border border-(--line) bg-(--soft) px-3 py-2 text-[12.5px]"
    >
      {torrents.slice(0, LISTED).map((torrent) => (
        <li className="flex justify-between gap-3" key={torrent.id} title={torrent.name}>
          <span className="truncate">{torrent.name}</span>
          {kept.includes(torrent) ? (
            <span className="text-muted-foreground shrink-0">files kept</span>
          ) : null}
        </li>
      ))}
      {hidden > 0 ? (
        <li className="text-muted-foreground">and {torrentCount(hidden)} more</li>
      ) : null}
    </ul>
  );
}
