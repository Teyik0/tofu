import { useMemo, useState } from "react";

import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";

const nothingPicked: ReadonlySet<string> = new Set();

export function useLibrarySelection(torrents: LibraryTorrent[], manage: boolean) {
  const [stored, setPicked] = useState(nothingPicked);
  const selection = useMemo(
    () => (stored.size > 0 ? torrents.filter((torrent) => stored.has(torrent.id)) : []),
    [stored, torrents],
  );
  let picked = stored;
  if (selection.length < stored.size) {
    picked = new Set(selection.map((torrent) => torrent.id));
    setPicked(picked);
  }
  return {
    clearSelection: () => setPicked(nothingPicked),
    pick: (ids: string[], on: boolean) => {
      if (manage) {
        setPicked((previous) => {
          const next = new Set(previous);
          for (const id of ids) {
            if (on) {
              next.add(id);
            } else {
              next.delete(id);
            }
          }
          return next;
        });
      }
    },
    picked,
    replaceSelection: (ids: string[]) => {
      if (manage) {
        setPicked(new Set(ids));
      }
    },
    selection,
  };
}
