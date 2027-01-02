import { stat } from "node:fs/promises";
import { isAbsolute, posix } from "node:path";

import { Effect } from "effect";

import type { ImportPlan } from "./plan";
import { missingFolder } from "./plan";

function parentOf(path: string) {
  const parent = posix.dirname(path);
  return parent === path || parent === "." ? null : parent;
}

function commonFolder(first: string, second: string) {
  const parts = second.split("/");
  const names = first.split("/");
  const different = names.findIndex((name, index) => name !== parts[index]);
  return different === -1 ? first : names.slice(0, different).join("/") || "/";
}

const highestMissing = Effect.fn("QbittorrentImport.highestMissing")(function* (path: string) {
  let highest = path;
  for (let parent = parentOf(path); parent !== null; parent = parentOf(parent)) {
    const folder = parent;
    const exists =
      isAbsolute(folder) &&
      (yield* Effect.tryPromise(() => stat(folder)).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ));
    if (exists) {
      return highest;
    }
    highest = parent;
  }
  return highest;
});

export const missingFolders = Effect.fn("QbittorrentImport.missingFolders")(function* (
  torrents: ImportPlan["preview"][],
) {
  const folders = new Map<string, { savePath: string; torrents: number }>();
  for (const { originalPath, reason, savePath } of torrents) {
    if (reason === missingFolder) {
      const counted = folders.get(originalPath)?.torrents ?? 0;
      folders.set(originalPath, { savePath, torrents: counted + 1 });
    }
  }
  const groups = new Map<string, { folder: string; torrents: number }>();
  for (const [folder, missing] of folders) {
    const highest = yield* highestMissing(missing.savePath);
    const group = groups.get(highest);
    groups.set(highest, {
      folder: group ? commonFolder(group.folder, folder) : folder,
      torrents: (group?.torrents ?? 0) + missing.torrents,
    });
  }
  return [...groups.values()];
});
