import type { TorrentChanges } from "../api/modules/torrents/helpers/library-changes";
import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import { TORRENT_CURSOR_HEADER } from "./protocol";

export function torrentReplica() {
  let epoch: string | null = null;
  let revision = 0;
  let torrents: LibraryTorrent[] = [];

  return {
    apply(state: { torrentChanges?: TorrentChanges; torrents: LibraryTorrent[] }) {
      const changes = state.torrentChanges;
      if (!changes) {
        epoch = null;
        return state.torrents;
      }
      if (changes.epoch === epoch ? changes.revision <= revision : !changes.complete) {
        return torrents;
      }
      if (changes.complete) {
        ({ torrents } = state);
      } else {
        const merged = new Map(torrents.map((torrent) => [torrent.id, torrent]));
        for (const id of changes.removed) {
          merged.delete(id);
        }
        for (const torrent of state.torrents) {
          merged.set(torrent.id, torrent);
        }
        torrents = [...merged.values()];
      }
      ({ epoch, revision } = changes);
      return torrents;
    },
    headers(): Record<string, string> {
      return epoch === null ? {} : { [TORRENT_CURSOR_HEADER]: `${epoch}:${revision}` };
    },
  };
}
