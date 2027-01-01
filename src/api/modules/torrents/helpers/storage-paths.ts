import { constants, lstatSync, realpathSync, statSync } from "node:fs";
import { access } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import type { EngineContext, Entry } from "./entries";
import { exactLstat, exactLstatSync, exactStats, sameIdentity, sameNumber } from "./file-identity";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import { datedWhenClosed } from "./storage";
import type { FileStats } from "./types";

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
    Effect.tryPromise({ catch: (cause) => cause, try: () => exactLstat(path) }).pipe(
      Effect.catchIf(missingPath, () => Effect.succeed(null)),
    ),
  );
  if (stored?.isFile()) {
    await access(path, constants.R_OK);
  }
  return stored;
}

export function recordedFiles({ storageFiles }: Entry) {
  return new Map(storageFiles.map((file) => [file.path, file]));
}

export const writesFinishedFile = (
  { readOnly, torrent }: Entry,
  { progress }: FileStats,
  before: StoredFileIdentity | undefined,
) => progress === 1 && !before?.complete && !readOnly && Boolean(torrent?.received);

export function recordedFile(recorded: StoredFileIdentity | undefined, path: string) {
  const stored = recorded && exactLstatSync(path);
  return (
    stored !== undefined &&
    recorded !== undefined &&
    sameNumber(stored, recorded) &&
    stored.size === recorded.size &&
    stored.mtimeMs === recorded.mtimeMs
  );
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

export function closingFiles(entry: Entry) {
  const received = Boolean(entry.torrent?.received);
  const closing = entry.storageFiles.flatMap((file) => {
    if (!file.complete || file.mtimeMs % 10 !== 0) {
      return [];
    }
    const path = resolvePath(entry.detail.savePath, file.path);
    const found = Effect.runSync(Effect.result(Effect.try(() => exactLstatSync(path))));
    const stored = Result.getOrUndefined(found);
    if (stored?.size !== file.size || !sameNumber(stored, file)) {
      return [];
    }
    const late = stored.mtimeMs !== file.mtimeMs;
    return late && !(received && datedWhenClosed(stored)) ? [] : [{ file, path }];
  });
  return () => {
    const dated = new Map<StoredFileIdentity, Partial<StoredFileIdentity>>();
    for (const { file, path } of closing) {
      const closed = Effect.runSync(Effect.result(Effect.try(() => exactLstatSync(path))));
      const stored = Result.getOrUndefined(closed);
      if (
        stored?.size === file.size &&
        stored.mtimeMs !== file.mtimeMs &&
        stored.birthtimeMs % 10 === 0 &&
        sameNumber(stored, file)
      ) {
        dated.set(file, { mtimeMs: stored.mtimeMs, verified: false });
      }
    }
    entry.storageFiles = entry.storageFiles.map((file) => ({ ...file, ...dated.get(file) }));
  };
}

/** The parent directories of each path below the root, deepest first. */
export function parentDirectories(root: string, paths: string[], includeRoot: boolean) {
  const directories = new Set<string>(includeRoot ? [root] : []);
  const base = resolvePath(root);
  for (const path of paths) {
    let parent = dirname(resolvePath(base, path));
    // A root given with a trailing separator must not walk past it.
    while (parent !== base && parent.startsWith(`${base}${sep}`)) {
      directories.add(parent);
      parent = dirname(parent);
    }
  }
  return [...directories].sort((a, b) => b.length - a.length);
}

const enginePartsFile = /^\.zigtorrent(?:-(?<owner>[0-9a-f]+))?\.parts$/u;

export function mayOwnPartsFile(name: string, id: string) {
  const owner = name.match(enginePartsFile)?.groups?.owner;
  return enginePartsFile.test(name) && (owner?.length !== id.length || owner === id);
}

export async function ownsPartsFile(path: string, id: string) {
  const header = await Bun.file(path).slice(4, 24).bytes();
  return Buffer.compare(header, Buffer.from(id, "hex")) === 0;
}

const unavailableStorageCodes = new Set(["ENOENT", "EACCES", "EPERM", "ENODEV", "EIO"]);

/** Physical file ownership keys shared by every torrent that claims its storage. */
export function storagePaths(ctx: EngineContext) {
  const { state } = ctx;

  function canonicalStorageRoot(root: StorageIdentity) {
    return (
      [...state.entries.values()].find(
        (entry) =>
          entry.storageRoot &&
          sameIdentity(entry.storageRoot, root) &&
          entry.storageRoot.canonicalPath,
      )?.storageRoot?.canonicalPath ?? root.canonicalPath
    );
  }

  /** The last canonical root recorded for an unavailable save path. */
  function unavailableRoot(savePath: string, cause: unknown) {
    const root = [...state.entries.values()].find(
      (entry) => entry.storageRoot && resolvePath(entry.detail.savePath) === resolvePath(savePath),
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

  /** The canonical root that ownership keys of one save path are resolved against. */
  function storageKeyRoot(savePath: string) {
    return Effect.runSync(
      Effect.try({
        catch: (cause) => cause,
        try: () =>
          canonicalStorageRoot(
            exactStats(statSync(savePath), () => statSync(savePath, { bigint: true })),
          ) ?? realpathSync(savePath),
      }).pipe(
        Effect.catchIf(
          (cause) => unavailableStorageCodes.has(errorCode(cause) ?? ""),
          (cause) => Effect.succeed(unavailableRoot(savePath, cause)),
        ),
      ),
    );
  }

  function storageKey(savePath: string, filePath: string) {
    const root = storageKeyRoot(savePath);
    if (root instanceof ElysiaStatus) {
      return root;
    }
    return resolvePath(root, filePath);
  }

  function reachableRoot(savePath: string) {
    const root = Effect.runSync(
      Effect.result(Effect.try({ catch: (cause) => cause, try: () => storageKeyRoot(savePath) })),
    );
    return Result.isFailure(root) || root.success instanceof ElysiaStatus ? null : root.success;
  }

  function verifiedOwner(
    { downloaded }: FileStats,
    identity: StoredFileIdentity | undefined,
    key: string,
  ) {
    if (downloaded === 0) {
      return false;
    }
    const recorded = Effect.runSync(
      Effect.result(
        Effect.try({ catch: (cause) => cause, try: () => recordedFile(identity, key) }),
      ),
    );
    return Result.isFailure(recorded) || recorded.success;
  }

  function protectedKeys(entry: Entry) {
    const { files, pieces, savePath } = entry.detail;
    if (entry.storageClaimed) {
      const root = storageKeyRoot(savePath);
      return root instanceof ElysiaStatus ? root : files.map(({ path }) => resolvePath(root, path));
    }
    const verified = pieces !== 0 && entry.storageFiles.length > 0;
    const root = verified ? reachableRoot(savePath) : null;
    if (root === null) {
      return [];
    }
    const identities = recordedFiles(entry);
    return files
      .filter((file) =>
        verifiedOwner(file, identities.get(file.path), resolvePath(root, file.path)),
      )
      .map(({ path }) => resolvePath(root, path));
  }

  function storageReservations(excluded: Set<Entry>) {
    const reserved = new Map<string, Entry>();
    for (const entry of state.entries.values()) {
      if (excluded.has(entry)) {
        continue;
      }
      const keys = protectedKeys(entry);
      if (keys instanceof ElysiaStatus) {
        return keys;
      }
      for (const key of keys) {
        reserved.set(key, entry);
      }
    }
    return reserved;
  }

  function libraryFiles() {
    const files = new Map<string, Entry>();
    for (const entry of state.entries.values()) {
      const { savePath } = entry.detail;
      for (const root of new Set([savePath, entry.storageRoot?.canonicalPath ?? savePath])) {
        for (const file of entry.detail.files) {
          files.set(resolvePath(root, file.path), entry);
        }
      }
    }
    return files;
  }

  return { libraryFiles, storageKey, storageReservations };
}

export type StoragePaths = ReturnType<typeof storagePaths>;
