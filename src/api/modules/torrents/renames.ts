import { rmdir } from "node:fs/promises";
import { posix } from "node:path";

import { Effect, Result } from "effect";
import { problem } from "elysia";

import type { TorrentRenameInput } from "./model";
import type { FileStats } from "./types";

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
  const insensitive = process.platform === "darwin" || process.platform === "win32";
  const paths = files.map((file) => {
    const path = localPaths.get(file.path) ?? file.path;
    return insensitive ? path.normalize("NFC").toLowerCase() : path;
  });
  const targets = new Set(paths);
  if (targets.size !== paths.length) {
    return problem(409, { detail: "Another torrent file already uses the requested name" });
  }
  for (const path of paths) {
    let directory = posix.dirname(path);
    while (directory !== "." && directory !== "/") {
      if (targets.has(directory)) {
        return problem(409, { detail: "Another torrent file already uses the requested name" });
      }
      directory = posix.dirname(directory);
    }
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
        return yield* Effect.fail(cause);
      }
    }
  }
});
