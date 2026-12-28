import { constants, lstatSync, realpathSync, statSync } from "node:fs";
import { access, lstat } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import type { EngineContext, Entry } from "./entries";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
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
    Effect.tryPromise({ catch: (cause) => cause, try: () => lstat(path) }).pipe(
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

export function recordedFile(recorded: StoredFileIdentity | undefined, path: string) {
  const stored = recorded && lstatSync(path, { throwIfNoEntry: false });
  return (
    stored !== undefined &&
    stored.ino === recorded?.ino &&
    stored.size === recorded.size &&
    stored.mtimeMs === recorded.mtimeMs
  );
}

function replacedFile(recorded: StoredFileIdentity | undefined, path: string, length: number) {
  const stored = lstatSync(path, { throwIfNoEntry: false });
  if (!stored) {
    return false;
  }
  if (!recorded || stored.size > length) {
    return stored.size > length;
  }
  return recorded.complete
    ? !recordedFile(recorded, path)
    : stored.ino !== recorded.ino || stored.size < recorded.size;
}

export function realFolder({ detail, storageRoot }: Entry) {
  const folder = resolvePath(detail.savePath);
  const linked = lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink();
  return (linked && storageRoot?.canonicalPath) || detail.savePath;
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

function diskFile({ detail }: Entry, file: FileStats) {
  const path = storagePath(detail.savePath, file.path);
  if (path instanceof ElysiaStatus) {
    return null;
  }
  const stored = lstatSync(path, { throwIfNoEntry: false });
  return stored ? { mark: `${stored.ino}:${stored.birthtimeMs}`, path, size: stored.size } : null;
}

export function claimFiles(entry: Entry, claimed: (file: FileStats) => boolean) {
  const known = entry.openedFiles;
  entry.openedFiles = entry.detail.files.map((file) => {
    if (claimed(file) || (!known && file.priority !== "skip")) {
      const stored = Effect.runSync(Effect.result(Effect.try(() => diskFile(entry, file))));
      return Result.isSuccess(stored) ? (stored.success?.mark ?? null) : null;
    }
    return known?.[file.index] ?? null;
  });
}

export function foreignFile(entry: Entry, file: FileStats) {
  const stored = Effect.runSync(Effect.result(Effect.try(() => diskFile(entry, file))));
  return (
    Result.isSuccess(stored) &&
    stored.success !== null &&
    stored.success.size > 0 &&
    stored.success.mark !== entry.openedFiles?.[file.index] &&
    !recordedFile(recordedFiles(entry).get(file.path), stored.success.path)
  );
}

export function foreignFileMessage(path: string) {
  return `Tofu did not create the file that is already at ${path}, so it was not changed. Verify the torrent to use this file, or move it to another folder.`;
}

export function foreignSelection(entry: Entry) {
  const { openedFiles, readOnly, storageClaimed, validateRetained } = entry;
  return !openedFiles || readOnly || !storageClaimed || validateRetained
    ? []
    : entry.detail.files.filter(
        (file) => file.priority !== "skip" && file.progress !== 1 && foreignFile(entry, file),
      );
}

export function sharesFiles({ detail }: Entry) {
  return detail.files.some((file) => {
    const path = storagePath(detail.savePath, file.path);
    return (
      !(path instanceof ElysiaStatus) &&
      (lstatSync(path, { throwIfNoEntry: false })?.nlink ?? 0) > 1
    );
  });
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

const caseInsensitive = process.platform === "darwin" || process.platform === "win32";

function foldedName(path: string) {
  return path.normalize("NFC").toLowerCase().toUpperCase().normalize("NFC");
}

function foldedPath(path: string) {
  return caseInsensitive ? foldedName(path) : path;
}

function sameFile(first: string, second: string) {
  const [one, other] = [first, second].map((path) => lstatSync(path, { throwIfNoEntry: false }));
  return one !== undefined && one.dev === other?.dev && one.ino === other.ino;
}

function canonicalFile(path: string) {
  const folder = Effect.runSync(
    Effect.result(Effect.try(() => realpathSync.native(dirname(path)))),
  );
  return Result.isSuccess(folder) ? join(folder.success, basename(path)) : path;
}

export type FileEvidence = "changed" | "none" | "unreadable" | "verified";

function fileEvidence(
  entry: Entry,
  file: FileStats,
  recorded: StoredFileIdentity | undefined,
  path: string,
): FileEvidence {
  if (!entry.validateRetained && (file.downloaded === 0 || entry.detail.pieces === 0)) {
    return "none";
  }
  const present = Effect.runSync(
    Effect.result(Effect.try(() => lstatSync(path, { throwIfNoEntry: false }) !== undefined)),
  );
  if (Result.isSuccess(present) && !present.success) {
    return "none";
  }
  const unchanged = Effect.runSync(Effect.result(Effect.try(() => recordedFile(recorded, path))));
  if (Result.isFailure(unchanged)) {
    return "unreadable";
  }
  return unchanged.success ? "verified" : "changed";
}

export function deletionEvidence(
  entry: Entry,
  file: FileStats,
  recorded: StoredFileIdentity | undefined,
  path: string,
): FileEvidence {
  if (!entry.storageClaimed || entry.validateRetained) {
    return fileEvidence(entry, file, recorded, path);
  }
  if (!recorded && file.priority === "skip" && file.downloaded === 0) {
    return "none";
  }
  const replaced = Effect.runSync(
    Effect.result(Effect.try(() => replacedFile(recorded, path, file.length))),
  );
  if (Result.isFailure(replaced)) {
    return "unreadable";
  }
  return replaced.success ? "changed" : "verified";
}

export interface StorageReservations {
  get: (key: string) => Entry | undefined;
  has: (key: string) => boolean;
  keys: () => string[];
  unconfirmed: (key: string) => Entry | undefined;
}

export function sameFileKeys(shared: StorageReservations) {
  const names = new Map<string, string[]>();
  for (const key of caseInsensitive ? [] : shared.keys()) {
    const name = foldedName(key);
    const keys = names.get(name);
    if (keys) {
      keys.push(key);
    } else {
      names.set(name, [key]);
    }
  }
  return (key: string) => [
    key,
    ...(names.get(foldedName(key)) ?? []).filter((other) => other !== key && sameFile(key, other)),
  ];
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
        try: () => canonicalStorageRoot(statSync(savePath)) ?? realpathSync.native(savePath),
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

  function otherClaimFiles({ otherClaim }: Entry) {
    if (!otherClaim) {
      return [];
    }
    const root = reachableRoot(otherClaim.savePath) ?? otherClaim.savePath;
    return otherClaim.paths.map((path) => ({
      evidence: "verified" as const,
      key: foldedPath(resolvePath(root, path)),
    }));
  }

  function protectedFiles(entry: Entry, roots: Map<string, string>) {
    const { files, pieces, savePath } = entry.detail;
    const claimed = entry.storageClaimed;
    if (!claimed && pieces === 0) {
      return [];
    }
    const root =
      roots.get(savePath) ?? (claimed ? storageKeyRoot(savePath) : reachableRoot(savePath));
    if (root === null) {
      return [];
    }
    if (root instanceof ElysiaStatus) {
      return root;
    }
    roots.set(savePath, root);
    if (claimed) {
      return files.map(({ path }) => ({
        evidence: "verified" as const,
        key: foldedPath(resolvePath(root, path)),
      }));
    }
    const recorded = recordedFiles(entry);
    return files.map((file) => {
      const target = resolvePath(root, file.path);
      return {
        evidence: fileEvidence(entry, file, recorded.get(file.path), target),
        key: foldedPath(target),
      };
    });
  }

  function storageReservations(excluded: Set<Entry>) {
    const reserved = new Map<string, Entry>();
    const changed = new Map<string, Entry>();
    const roots = new Map<string, string>();
    for (const entry of state.entries.values()) {
      if (excluded.has(entry)) {
        continue;
      }
      const files = protectedFiles(entry, roots);
      if (files instanceof ElysiaStatus) {
        return files;
      }
      for (const { evidence, key } of [...otherClaimFiles(entry), ...files]) {
        if (evidence !== "none") {
          (evidence === "changed" ? changed : reserved).set(key, entry);
        }
      }
    }
    return {
      get: (key) => reserved.get(foldedPath(key)),
      has: (key) => reserved.has(foldedPath(key)),
      keys: () => [...reserved.keys(), ...changed.keys()],
      unconfirmed: (key) => changed.get(foldedPath(key)),
    } satisfies StorageReservations;
  }

  function libraryFiles() {
    const files = new Map<string, Entry>();
    const reachable = new Map<string, string>();
    for (const entry of state.entries.values()) {
      const { savePath } = entry.detail;
      const root = reachable.get(savePath) ?? reachableRoot(savePath) ?? savePath;
      reachable.set(savePath, root);
      for (const folder of new Set([savePath, root, entry.storageRoot?.canonicalPath ?? root])) {
        for (const file of entry.detail.files) {
          const key = foldedPath(resolvePath(folder, file.path));
          if (entry.storageClaimed || !files.has(key)) {
            files.set(key, entry);
          }
        }
      }
    }
    const get = (path: string) =>
      files.get(foldedPath(path)) ?? files.get(foldedPath(canonicalFile(path)));
    return { get, has: (path: string) => get(path) !== undefined };
  }

  return { libraryFiles, storageKey, storageReservations };
}

export type StoragePaths = ReturnType<typeof storagePaths>;
