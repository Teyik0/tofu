import { unlink } from "node:fs/promises";
import { extname, resolve } from "node:path";

import { settled } from "../../../lib/db";
import type { EngineContext } from "./entries";
import type { ExactStats } from "./file-identity";
import { exactLstatSync, exactStat, sameIdentity } from "./file-identity";

export function sourceFiles({ db, state }: EngineContext) {
  function usedByTorrent(source: ExactStats) {
    return [...state.entries.values()].some(({ detail }) =>
      detail.files.some((file) => {
        if (extname(file.path).toLowerCase() !== ".torrent") {
          return false;
        }
        const stored = exactLstatSync(resolve(detail.savePath, file.path));
        return stored !== undefined && sameIdentity(stored, source);
      }),
    );
  }

  async function deleteSource(path: string, read: ExactStats) {
    await settled(db);
    const current = await exactStat(path);
    const unchanged =
      sameIdentity(current, read) && current.size === read.size && current.mtimeMs === read.mtimeMs;
    if (!unchanged || usedByTorrent(current)) {
      return false;
    }
    await unlink(path);
    return true;
  }

  return { deleteSource };
}
