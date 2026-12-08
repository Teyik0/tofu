import { rmdir } from "node:fs/promises";
import { posix } from "node:path";

import { Effect, Result } from "effect";
import { problem } from "elysia";

import { instance } from "../../lib/instance";
import { operationLog } from "../../lib/logger.plugin";
import type { TorrentRenameInput } from "./model";
import type { FileStats } from "./types";

/**
 * Whether a renamed path takes the name of another torrent file, or a file and a folder, on this
 * platform's file system. Only collisions with a renamed file count, so case-only siblings
 * elsewhere in the torrent do not block the rename.
 */
function renameCollides(files: FileStats[], localPaths: Map<string, string>) {
  const insensitive = process.platform === "darwin" || process.platform === "win32";
  // Each path key records whether a renamed file uses it.
  const targets = new Map<string, boolean>();
  for (const file of files) {
    const next = localPaths.get(file.path);
    const path = next ?? file.path;
    const key = insensitive ? path.normalize("NFC").toLowerCase() : path;
    const renamed = next !== undefined;
    const existing = targets.get(key);
    if (existing !== undefined && (renamed || existing)) {
      return true;
    }
    targets.set(key, renamed);
  }
  for (const [path, renamed] of targets) {
    let directory = posix.dirname(path);
    while (directory !== "." && directory !== "/") {
      const ancestor = targets.get(directory);
      if (ancestor !== undefined && (renamed || ancestor)) {
        return true;
      }
      directory = posix.dirname(directory);
    }
  }
  return false;
}

/** Compose local renames while retaining the immutable paths encoded in the torrent metadata. */
export function renamedPaths(
  files: FileStats[],
  mapping: Record<string, string>,
  input: TorrentRenameInput,
) {
  const parent = posix.dirname(input.path);
  const replacement = parent === "." ? input.name : `${parent}/${input.name}`;
  const localPaths = new Map<string, string>();
  const originalPaths = new Map(
    Object.entries(mapping).map(([original, local]) => [local, original]),
  );
  const filePaths = new Map(Object.entries(mapping));
  for (const file of files) {
    if (file.path !== input.path && !file.path.startsWith(`${input.path}/`)) {
      continue;
    }
    const next = `${replacement}${file.path.slice(input.path.length)}`;
    const original = originalPaths.get(file.path) ?? file.path;
    localPaths.set(file.path, next);
    if (next === original) {
      filePaths.delete(original);
    } else {
      filePaths.set(original, next);
    }
  }
  if (localPaths.size === 0) {
    return problem(404, { detail: "This file or folder is not part of the torrent" });
  }
  if (renameCollides(files, localPaths)) {
    return problem(409, { detail: "Another torrent file already uses the requested name" });
  }
  const directories = new Set(
    [...localPaths.keys()].flatMap((path) => {
      const segments = path.split("/");
      segments.pop();
      return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
    }),
  );
  return {
    directories: [...directories],
    filePaths: Object.fromEntries(filePaths),
    localPaths,
    replacement,
    rollbackDirectories: [
      ...new Set(
        [...localPaths.values()].flatMap((path) => {
          const segments = path.split("/");
          segments.pop();
          return segments
            .map((_, index) => segments.slice(0, index + 1).join("/"))
            .filter(
              (directory) => directory === replacement || directory.startsWith(`${replacement}/`),
            );
        }),
      ),
    ],
  };
}

/** Remove only empty old folders; files outside the torrent stay in place. */
export const pruneRenameDirectories = Effect.fn("Torrent.rename.cleanupDirectories")(function* (
  directories: string[],
) {
  for (const directory of directories) {
    const removed = yield* Effect.result(
      Effect.tryPromise({ catch: (error) => error, try: () => rmdir(directory) }),
    );
    if (Result.isFailure(removed)) {
      const cause = removed.failure;
      if (!(
        cause instanceof Error &&
        "code" in cause &&
        ["ENOENT", "ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(String(cause.code))
      )) {
        // The files have already moved: a folder that cannot be removed must not leave the
        // operation pending, so the failure is logged and the remaining folders are pruned.
        const { emit, log } = operationLog();
        log.set({
          component: "torrent-rename",
          context: { directory },
          dataDir: instance.dataDir,
          error: cause,
          operation: "cleanup-directories",
        });
        log.setLevel("warn");
        emit();
      }
    }
  }
});
