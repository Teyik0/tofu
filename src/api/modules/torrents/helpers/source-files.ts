import type { Stats } from "node:fs";
import { lstatSync } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import { extname, resolve } from "node:path";

import type { EngineContext } from "./entries";

export function sourceFiles({ state }: EngineContext) {
  function usedByTorrent({ dev, ino }: Stats) {
    return [...state.entries.values()].some(({ detail }) =>
      detail.files.some((file) => {
        if (extname(file.path).toLowerCase() !== ".torrent") {
          return false;
        }
        const stored = lstatSync(resolve(detail.savePath, file.path), { throwIfNoEntry: false });
        return stored?.dev === dev && stored.ino === ino;
      }),
    );
  }

  async function deleteSource(path: string, read: Stats) {
    const current = await stat(path);
    const unchanged = (["dev", "ino", "size", "mtimeMs"] as const).every(
      (field) => current[field] === read[field],
    );
    if (!unchanged || usedByTorrent(current)) {
      return false;
    }
    await unlink(path);
    return true;
  }

  return { deleteSource };
}
