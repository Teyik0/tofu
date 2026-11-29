import { constants, lstatSync, realpathSync, statSync } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

import { Effect } from "effect";
import { ElysiaStatus, problem } from "elysia";

import type { EngineContext, Entry } from "./entries";
import type { StorageIdentity } from "./storage";

function errorCode(cause: unknown) {
  return cause instanceof Error && "code" in cause ? String(cause.code) : null;
}

/** A filesystem failure caused by a path that does not exist. */
export function missingPath(cause: unknown) {
  return errorCode(cause) === "ENOENT";
}

/** The file's identity, or null when it does not exist; other filesystem failures propagate. */
export async function storedFile(path: string) {
  const stored = await Effect.runPromise(
    Effect.tryPromise({ catch: (cause) => cause, try: () => lstat(path) }).pipe(
      Effect.catchIf(missingPath, () => Effect.succeed(null)),
    ),
  );
  if (stored?.isFile()) {
    await access(path, constants.R_OK);
  }
  return stored;
}

/** Resolves a torrent file inside its save path, refusing traversal and symbolic links. */
export function storagePath(savePath: string, filePath: string) {
  const path = resolvePath(savePath, filePath);
  const within = relative(savePath, path);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    return problem(400, { detail: "File path outside the download folder" });
  }
  let parent = savePath;
  for (const part of within.split(sep)) {
    const component = join(parent, part);
    parent = component;
    // The first missing component ends the walk; other filesystem failures propagate.
    const inspected = lstatSync(component, { throwIfNoEntry: false });
    if (!inspected) {
      break;
    }
    if (inspected.isSymbolicLink()) {
      return problem(409, { detail: "A symbolic link is present in the file path" });
    }
  }
  return path;
}

/** The parent directories of each path below the root, deepest first. */
export function parentDirectories(root: string, paths: string[], includeRoot: boolean) {
  const directories = new Set<string>(includeRoot ? [root] : []);
  for (const path of paths) {
    let parent = dirname(join(root, path));
    while (parent !== root) {
      directories.add(parent);
      parent = dirname(parent);
    }
  }
  return [...directories].sort((a, b) => b.length - a.length);
}

const unavailableStorageCodes = new Set(["ENOENT", "EACCES", "EPERM", "ENODEV", "EIO"]);

/** Physical file ownership keys shared by every torrent that claims its storage. */
export function storagePaths(ctx: EngineContext) {
  const { state } = ctx;

  function canonicalStorageRoot(root: StorageIdentity) {
    return (
      [...state.entries.values()].find(
        (entry) =>
          entry.storageRoot?.dev === root.dev &&
          entry.storageRoot.ino === root.ino &&
          entry.storageRoot.canonicalPath,
      )?.storageRoot?.canonicalPath ?? root.canonicalPath
    );
  }

  /** The last canonical root recorded for an unavailable save path. */
  function unavailableRoot(savePath: string, cause: unknown) {
    const root = [...state.entries.values()].find(
      (entry) => resolvePath(entry.detail.savePath) === resolvePath(savePath),
    )?.storageRoot;
    const canonical = root ? canonicalStorageRoot(root) : undefined;
    if (canonical) {
      return canonical;
    }
    if (missingPath(cause)) {
      return savePath;
    }
    return problem(409, {
      detail: "Restore access to the unavailable destination before checking file ownership.",
    });
  }

  function storageKey(savePath: string, filePath: string) {
    const root = Effect.runSync(
      Effect.try({
        catch: (cause) => cause,
        try: () => canonicalStorageRoot(statSync(savePath)) ?? realpathSync(savePath),
      }).pipe(
        Effect.catchIf(
          (cause) => unavailableStorageCodes.has(errorCode(cause) ?? ""),
          (cause) => Effect.succeed(unavailableRoot(savePath, cause)),
        ),
      ),
    );
    if (root instanceof ElysiaStatus) {
      return root;
    }
    return resolvePath(root, filePath);
  }

  function storageReservations(excluded: Set<Entry>) {
    const reserved = new Set<string>();
    for (const entry of state.entries.values()) {
      if (excluded.has(entry) || !entry.storageClaimed) {
        continue;
      }
      for (const file of entry.detail.files) {
        const key = storageKey(entry.detail.savePath, file.path);
        if (key instanceof ElysiaStatus) {
          return key;
        }
        reserved.add(key);
      }
    }
    return reserved;
  }

  return { storageKey, storageReservations };
}

export type StoragePaths = ReturnType<typeof storagePaths>;
