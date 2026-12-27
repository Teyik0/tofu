import type { LibraryTorrent } from "../../api/modules/torrents/helpers/projection";
import { torrentCount } from "../../lib/bulk-report";

const LISTED = 6;

export function TorrentNames({ torrents }: { torrents: LibraryTorrent[] }) {
  const hidden = torrents.length - LISTED;
  return (
    <ul
      aria-label="Selected torrents"
      className="m-0 flex list-none flex-col gap-1 rounded-lg border border-(--line) bg-(--soft) px-3 py-2 text-[12.5px]"
    >
      {torrents.slice(0, LISTED).map((torrent) => (
        <li className="truncate" key={torrent.id} title={torrent.name}>
          {torrent.name}
        </li>
      ))}
      {hidden > 0 ? (
        <li className="text-muted-foreground">and {torrentCount(hidden)} more</li>
      ) : null}
    </ul>
  );
}
