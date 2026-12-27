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

import { Effect } from "effect";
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

function storageClaims({ detail, incoming, storageClaimed }: Entry): StorageClaim[] {
  const claims = incoming ? [incoming] : [];
  if (storageClaimed) {
    claims.push({ paths: detail.files.map((file) => file.path), savePath: detail.savePath });
  }
  return claims;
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
  claims: StorageClaim[];
  files: FileStats[];
  incoming: StorageClaim | undefined;
  savePath: string;
  storageClaimed: boolean;
  storageRoot: StorageIdentity | null;
}

export interface StorageReservations {
  has: (key: string) => boolean;
  key: (savePath: string, filePath: string) => string | ElysiaStatus<409, { detail: string }>;
  keys: () => string[];
}

interface ClaimedFolder {
  entries: Set<Entry>;
  owners: Map<string, Entry[]>;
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
      for (const path of claim.paths.map(normalize)) {
        const remaining = folder.owners.get(path)?.filter((owner) => owner !== entry);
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
      for (const path of claim.paths.map(normalize)) {
        folder.owners.set(path, [...(folder.owners.get(path) ?? []), entry]);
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

  function storageReservations(excluded: Set<Entry>) {
    reconcile();
    const observedRoots = new Map<string, ReturnType<typeof storageKeyRoot>>();
    const claimedRoots = new Map<string, ClaimedFolder["owners"][]>();

    function observedRoot(savePath: string) {
      const root = observedRoots.get(savePath) ?? storageKeyRoot(savePath);
      observedRoots.set(savePath, root);
      return root;
    }

    function ownedByOthers(owners: Entry[] | undefined) {
      return owners?.some((owner) => !excluded.has(owner)) ?? false;
    }

    for (const [savePath, { entries, owners }] of folders) {
      if (!entries.values().some((entry) => !excluded.has(entry))) {
        continue;
      }
      const root = observedRoot(savePath);
      if (root instanceof ElysiaStatus) {
        return root;
      }
      claimedRoots.set(root, [...(claimedRoots.get(root) ?? []), owners]);
    }

    function key(savePath: string, filePath: string) {
      const root = observedRoot(savePath);
      return root instanceof ElysiaStatus ? root : resolvePath(root, filePath);
    }

    function has(path: string) {
      let folder = path;
      while (dirname(folder) !== folder) {
        folder = dirname(folder);
        const claims = claimedRoots.get(folder);
        const filePath = claims && relative(folder, path);
        if (filePath && claims.some((owners) => ownedByOthers(owners.get(filePath)))) {
          return true;
        }
      }
      return false;
    }

    function keys() {
      return [...claimedRoots].flatMap(([root, claims]) =>
        claims.flatMap((owners) =>
          [...owners]
            .filter(([, claimants]) => ownedByOthers(claimants))
            .map(([filePath]) => resolvePath(root, filePath)),
        ),
      );
    }

    return { has, key, keys } satisfies StorageReservations;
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
