import { constants, lstatSync, realpathSync, statSync } from "node:fs";
import { access, lstat } from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import type { EngineContext, EngineState, Entry, StorageClaim } from "./entries";
import type { StorageIdentity } from "./storage";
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

export function recordedFile(entry: Entry, filePath: string, path: string) {
  const recorded = entry.storageFiles.find((file) => file.path === filePath);
  if (!recorded) {
    return false;
  }
  const stored = lstatSync(path, { throwIfNoEntry: false });
  return (
    stored !== undefined &&
    stored.ino === recorded.ino &&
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

const unavailableStorageCodes = new Set(["ENOENT", "EACCES", "EPERM", "ENODEV", "EIO"]);

interface IndexedClaim extends StorageClaim {
  held: boolean;
}

function storageClaims({ detail, incoming, storageClaimed }: Entry): IndexedClaim[] {
  const claims = incoming ? [{ ...incoming, held: true }] : [];
  const paths = detail.files.map((file) => file.path);
  return [...claims, { held: storageClaimed, paths, savePath: detail.savePath }];
}

function holdsFolder(entry: Entry, savePath: string) {
  return (
    entry.incoming?.savePath === savePath ||
    (entry.storageClaimed && entry.detail.savePath === savePath)
  );
}

const caseInsensitive = process.platform === "darwin" || process.platform === "win32";

function foldedPath(path: string) {
  return caseInsensitive ? path.normalize("NFC").toLowerCase().toUpperCase() : path;
}

export function fileEvidence(entry: Entry, filePath: string, path: string) {
  const file = entry.detail.files.find((candidate) => candidate.path === filePath);
  if (!file || file.downloaded === 0 || entry.detail.pieces === 0) {
    return "none";
  }
  const present = Effect.runSync(
    Effect.result(Effect.try(() => lstatSync(path, { throwIfNoEntry: false }) !== undefined)),
  );
  if (Result.isSuccess(present) && !present.success) {
    return "none";
  }
  const recorded = Effect.runSync(
    Effect.result(Effect.try(() => recordedFile(entry, filePath, path))),
  );
  return Result.isFailure(recorded) || recorded.success ? "verified" : "changed";
}

function samePaths(before: FileStats[], after: FileStats[]) {
  return (
    before === after ||
    (before.length === after.length &&
      before.every((file, index) => file.path === after[index]?.path))
  );
}

function sameRoot(before: StorageIdentity | null, after: StorageIdentity | null) {
  return (
    before === after ||
    (before?.dev === after?.dev &&
      before?.ino === after?.ino &&
      before?.canonicalPath === after?.canonicalPath)
  );
}

interface IndexedEntry {
  claims: IndexedClaim[];
  files: FileStats[];
  incoming: StorageClaim | undefined;
  savePath: string;
  storageClaimed: boolean;
  storageRoot: StorageIdentity | null;
}

export interface StorageReservations {
  get: (key: string) => Entry | undefined;
  has: (key: string) => boolean;
  key: (savePath: string, filePath: string) => string | ElysiaStatus<409, { detail: string }>;
  unconfirmed: (key: string) => Entry | undefined;
}

interface FileOwner {
  entry: Entry;
  held: boolean;
  path: string;
}

interface ClaimedFolder {
  entries: Set<Entry>;
  owners: Map<string, FileOwner[]>;
}

function ownerKey(filePath: string) {
  return foldedPath(normalize(filePath));
}

function ownershipIndex(state: EngineState) {
  const indexed = new Map<Entry, IndexedEntry>();
  const folders = new Map<string, ClaimedFolder>();
  let canonicalPaths: Map<string, string> | null = null;

  function remove(entry: Entry) {
    for (const claim of indexed.get(entry)?.claims ?? []) {
      const folder = folders.get(claim.savePath);
      if (!folder) {
        continue;
      }
      for (const path of claim.paths.map(ownerKey)) {
        const remaining = folder.owners.get(path)?.filter((owner) => owner.entry !== entry);
        if (remaining?.length) {
          folder.owners.set(path, remaining);
        } else {
          folder.owners.delete(path);
        }
      }
      folder.entries.delete(entry);
      if (folder.entries.size === 0) {
        folders.delete(claim.savePath);
      }
    }
    indexed.delete(entry);
  }

  function insert(entry: Entry) {
    const claims = storageClaims(entry);
    for (const claim of claims) {
      const folder: ClaimedFolder = folders.get(claim.savePath) ?? {
        entries: new Set(),
        owners: new Map(),
      };
      folders.set(claim.savePath, folder);
      folder.entries.add(entry);
      for (const path of claim.paths) {
        const key = ownerKey(path);
        folder.owners.set(key, [
          ...(folder.owners.get(key) ?? []),
          { entry, held: claim.held, path },
        ]);
      }
    }
    indexed.set(entry, {
      claims,
      files: entry.detail.files,
      incoming: entry.incoming,
      savePath: entry.detail.savePath,
      storageClaimed: entry.storageClaimed,
      storageRoot: entry.storageRoot,
    });
  }

  function reconcileEntry(entry: Entry) {
    const known = indexed.get(entry);
    if (!(known && sameRoot(known.storageRoot, entry.storageRoot))) {
      canonicalPaths = null;
    }
    if (
      known &&
      known.savePath === entry.detail.savePath &&
      known.storageClaimed === entry.storageClaimed &&
      known.incoming === entry.incoming &&
      samePaths(known.files, entry.detail.files)
    ) {
      known.files = entry.detail.files;
      known.storageRoot = entry.storageRoot;
      return;
    }
    remove(entry);
    insert(entry);
  }

  function reconcile() {
    for (const entry of state.entries.values()) {
      reconcileEntry(entry);
    }
    if (indexed.size === state.entries.size) {
      return;
    }
    for (const entry of indexed.keys()) {
      if (state.entries.get(entry.detail.id) !== entry) {
        canonicalPaths = null;
        remove(entry);
      }
    }
  }

  function canonicalPathOf({ canonicalPath, dev, ino }: StorageIdentity) {
    if (!canonicalPaths) {
      canonicalPaths = new Map();
      for (const { storageRoot } of state.entries.values()) {
        const identity = `${storageRoot?.dev}:${storageRoot?.ino}`;
        if (storageRoot?.canonicalPath && !canonicalPaths.has(identity)) {
          canonicalPaths.set(identity, storageRoot.canonicalPath);
        }
      }
    }
    return canonicalPaths.get(`${dev}:${ino}`) ?? canonicalPath;
  }

  return { canonicalPathOf, folders, reconcile };
}

/** Physical file ownership keys shared by every torrent that claims its storage. */
export function storagePaths(ctx: EngineContext) {
  const { state } = ctx;
  const { canonicalPathOf, folders, reconcile } = ownershipIndex(state);

  /** The last canonical root recorded for an unavailable save path. */
  function unavailableRoot(savePath: string, cause: unknown) {
    const folder = resolvePath(savePath);
    const root = [...state.entries.values()].find(
      (entry) => entry.storageRoot && resolvePath(entry.detail.savePath) === folder,
    )?.storageRoot;
    const canonical = root ? canonicalPathOf(root) : undefined;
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
        try: () => canonicalPathOf(statSync(savePath)) ?? realpathSync(savePath),
      }).pipe(
        Effect.catchIf(
          (cause) => unavailableStorageCodes.has(errorCode(cause) ?? ""),
          (cause) => Effect.succeed(unavailableRoot(savePath, cause)),
        ),
      ),
    );
  }

  function reachableRoot(savePath: string) {
    const root = Effect.runSync(
      Effect.result(Effect.try({ catch: (cause) => cause, try: () => storageKeyRoot(savePath) })),
    );
    return Result.isFailure(root) || root.success instanceof ElysiaStatus ? null : root.success;
  }

  function protectedRoot(savePath: string, entries: Set<Entry>, excluded: Set<Entry>) {
    const others = () => entries.values().filter((entry) => !excluded.has(entry));
    if (others().some((entry) => holdsFolder(entry, savePath))) {
      return storageKeyRoot(savePath);
    }
    return others().some((entry) => entry.detail.pieces !== 0) ? reachableRoot(savePath) : null;
  }

  function storageReservations(excluded: Set<Entry>) {
    reconcile();
    const observedRoots = new Map<string, ReturnType<typeof storageKeyRoot>>();
    const claimedRoots = new Map<string, { owners: ClaimedFolder["owners"]; root: string }[]>();

    for (const [savePath, { entries, owners }] of folders) {
      const root = protectedRoot(savePath, entries, excluded);
      if (root instanceof ElysiaStatus) {
        return root;
      }
      if (root !== null) {
        observedRoots.set(savePath, root);
        const folder = foldedPath(root);
        claimedRoots.set(folder, [...(claimedRoots.get(folder) ?? []), { owners, root }]);
      }
    }

    function key(savePath: string, filePath: string) {
      const root = observedRoots.get(savePath) ?? storageKeyRoot(savePath);
      observedRoots.set(savePath, root);
      return root instanceof ElysiaStatus ? root : resolvePath(root, filePath);
    }

    function ownerOf(target: string, accepted: (owner: FileOwner, root: string) => boolean) {
      const path = foldedPath(target);
      let folder = path;
      while (dirname(folder) !== folder) {
        folder = dirname(folder);
        for (const { owners, root } of claimedRoots.get(folder) ?? []) {
          const owner = owners
            .get(relative(folder, path))
            ?.find((candidate) => !excluded.has(candidate.entry) && accepted(candidate, root));
          if (owner) {
            return owner.entry;
          }
        }
      }
    }

    function evidence({ entry, path }: FileOwner, root: string) {
      return fileEvidence(entry, path, resolvePath(root, path));
    }

    function get(path: string) {
      return ownerOf(path, (owner, root) => owner.held || evidence(owner, root) === "verified");
    }

    function has(path: string) {
      return get(path) !== undefined;
    }

    function unconfirmed(path: string) {
      return ownerOf(path, (owner, root) => !owner.held && evidence(owner, root) === "changed");
    }

    return { get, has, key, unconfirmed } satisfies StorageReservations;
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

  return { libraryFiles, storageReservations };
}

export type StoragePaths = ReturnType<typeof storagePaths>;
