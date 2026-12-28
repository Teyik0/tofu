import type { LibraryTorrent } from "./projection";

export interface TorrentChanges {
  complete: boolean;
  epoch: string;
  removed: string[];
  revision: number;
}

export function libraryChanges() {
  const epoch = crypto.randomUUID();
  const known = new Map<string, { content: string; revision: number }>();
  const removed = new Map<string, number>();
  let revision = 0;

  function record(torrents: LibraryTorrent[]) {
    const next = revision + 1;
    const present = new Set<string>();
    for (const torrent of torrents) {
      const content = JSON.stringify(torrent);
      present.add(torrent.id);
      if (known.get(torrent.id)?.content !== content) {
        known.set(torrent.id, { content, revision: next });
        removed.delete(torrent.id);
        revision = next;
      }
    }
    for (const id of known.keys()) {
      if (!present.has(id)) {
        known.delete(id);
        removed.set(id, next);
        revision = next;
      }
    }
  }

  return (
    torrents: LibraryTorrent[],
    cursor: string | null,
  ): { torrentChanges: TorrentChanges; torrents: LibraryTorrent[] } => {
    record(torrents);
    const [knownEpoch, position] = cursor?.split(":") ?? [];
    const since = Number(position);
    if (knownEpoch !== epoch || !(since >= 0 && since <= revision)) {
      return { torrentChanges: { complete: true, epoch, removed: [], revision }, torrents };
    }
    return {
      torrentChanges: {
        complete: false,
        epoch,
        removed: [...removed].flatMap(([id, at]) => (at > since ? [id] : [])),
        revision,
      },
      torrents: torrents.filter((torrent) => (known.get(torrent.id)?.revision ?? 0) > since),
    };
  };
}
