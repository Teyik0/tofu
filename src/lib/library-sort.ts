import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import type { TorrentStatus } from "../api/modules/torrents/helpers/types";

type SortDirection = "asc" | "desc";

export const librarySorts = [
  { initial: "desc", label: "Date added", value: "added" },
  { initial: "desc", label: "Date completed", value: "completed" },
  { initial: "asc", label: "Name", value: "name" },
  { initial: "desc", label: "Size", value: "size" },
  { initial: "desc", label: "Progress", value: "progress" },
  { initial: "asc", label: "Status", value: "status" },
  { initial: "desc", label: "Download speed", value: "download" },
  { initial: "desc", label: "Upload speed", value: "upload" },
  { initial: "asc", label: "Time left", value: "eta" },
  { initial: "desc", label: "Ratio", value: "ratio" },
  { initial: "asc", label: "Queue order", value: "queue" },
] as const satisfies readonly { initial: SortDirection; label: string; value: string }[];

export interface LibrarySort {
  direction: SortDirection;
  key: (typeof librarySorts)[number]["value"];
}

export const defaultLibrarySort: LibrarySort = { direction: "desc", key: "added" };

export function serializeLibrarySort({ direction, key }: LibrarySort) {
  return `${key}-${direction}`;
}

export function parseLibrarySort(stored: unknown): LibrarySort {
  const [key, direction] = typeof stored === "string" ? stored.split("-") : [];
  const known = librarySorts.find((item) => item.value === key);
  return known && (direction === "asc" || direction === "desc")
    ? { direction, key: known.value }
    : defaultLibrarySort;
}

const statusOrder: { [Status in TorrentStatus]: number } = {
  checking: 2,
  downloading: 0,
  error: 8,
  idle: 4,
  metadata: 1,
  moving: 3,
  paused: 7,
  queued: 5,
  seeding: 6,
};

export const selectedSize = ({ length, selected }: LibraryTorrent) => selected.length || length;

export const holdsEveryFile = ({ downloaded, length, progress }: LibraryTorrent) =>
  progress === 1 && downloaded === length;

const sortValues: { [Key in LibrarySort["key"]]: (torrent: LibraryTorrent) => number | null } = {
  added: (torrent) => torrent.addedAt,
  completed: (torrent) => torrent.completedAt,
  download: (torrent) => torrent.downloadSpeed,
  eta: (torrent) => torrent.eta,
  name: () => 0,
  progress: (torrent) => torrent.progress,
  queue: (torrent) => torrent.queuePosition,
  ratio: (torrent) => torrent.ratio,
  size: (torrent) => selectedSize(torrent) || null,
  status: (torrent) => statusOrder[torrent.status],
  upload: (torrent) => torrent.uploadSpeed,
};

const names = new Intl.Collator("en-US", { numeric: true });

export function sortTorrents(torrents: LibraryTorrent[], { direction, key }: LibrarySort) {
  const sign = direction === "asc" ? 1 : -1;
  const value = sortValues[key];
  return torrents.toSorted((a, b) => {
    const left = value(a);
    const right = value(b);
    if (left !== right) {
      if (left === null || right === null) {
        return left === null ? 1 : -1;
      }
      return sign * (left - right);
    }
    return (
      (key === "name" ? sign * names.compare(a.name, b.name) : b.addedAt - a.addedAt) ||
      (a.id < b.id ? -1 : 1)
    );
  });
}
