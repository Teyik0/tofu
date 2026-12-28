import { constants, lstatSync, realpathSync, statSync } from "node:fs";
import { access, lstat } from "node:fs/promises";
import {
  basename,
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
  key: (savePath: string, filePath: string) => string | ElysiaStatus<409, { detail: string }>;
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

function ownedName(path: string) {
  return foldedPath(normalize(path));
}

interface IndexedClaim extends StorageClaim {
  held: boolean;
}

function storageClaims({ detail, otherClaim, storageClaimed }: Entry): IndexedClaim[] {
  const claims = otherClaim ? [{ ...otherClaim, held: true }] : [];
  const paths = detail.files.map((file) => file.path);
  return [...claims, { held: storageClaimed, paths, savePath: detail.savePath }];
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
  otherClaim: StorageClaim | undefined;
  savePath: string;
  storageClaimed: boolean;
  storageRoot: StorageIdentity | null;
}

interface FileOwner {
  entry: Entry;
  file: number;
  held: boolean;
}

interface ClaimedFolder {
  entries: Set<Entry>;
  owners: Map<string, FileOwner[]>;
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
      for (const path of claim.paths.map(ownedName)) {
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
      for (const [file, path] of claim.paths.map(ownedName).entries()) {
        folder.owners.set(path, [
          ...(folder.owners.get(path) ?? []),
          { entry, file, held: claim.held },
        ]);
      }
    }
    indexed.set(entry, {
      claims,
      files: entry.detail.files,
      otherClaim: entry.otherClaim,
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
      known.otherClaim === entry.otherClaim &&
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

const unavailableStorageCodes = new Set(["ENOENT", "EACCES", "EPERM", "ENODEV", "EIO"]);

/** Physical file ownership keys shared by every torrent that claims its storage. */
export function storagePaths(ctx: EngineContext) {
  const { state } = ctx;
  const { canonicalPathOf, folders, reconcile } = ownershipIndex(state);

  /** The last canonical root recorded for an unavailable save path. */
  function unavailableRoot(savePath: string, cause: unknown) {
    const root = [...state.entries.values()].find(
      (entry) => entry.storageRoot && resolvePath(entry.detail.savePath) === resolvePath(savePath),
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
        try: () => canonicalPathOf(statSync(savePath)) ?? realpathSync.native(savePath),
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
    if (
      others().some(({ detail, storageClaimed }) => storageClaimed && detail.savePath === savePath)
    ) {
      return storageKeyRoot(savePath);
    }
    if (others().some(({ otherClaim }) => otherClaim?.savePath === savePath)) {
      return reachableRoot(savePath) ?? savePath;
    }
    return others().some(({ detail }) => detail.pieces !== 0) ? reachableRoot(savePath) : null;
  }

  function storageReservations(excluded: Set<Entry>) {
    reconcile();
    const observedRoots = new Map<string, ReturnType<typeof storageKeyRoot>>();
    const claimedRoots = new Map<string, { owners: ClaimedFolder["owners"]; root: string }[]>();
    const recordedOf = new Map<Entry, ReturnType<typeof recordedFiles>>();

    for (const [savePath, { entries, owners }] of folders) {
      const root = protectedRoot(savePath, entries, excluded);
      if (root instanceof ElysiaStatus) {
        return root;
      }
      if (root !== null) {
        observedRoots.set(savePath, root);
        const name = foldedPath(resolvePath(root));
        claimedRoots.set(name, [...(claimedRoots.get(name) ?? []), { owners, root }]);
      }
    }

    function key(savePath: string, filePath: string) {
      const root = observedRoots.get(savePath) ?? storageKeyRoot(savePath);
      observedRoots.set(savePath, root);
      return root instanceof ElysiaStatus ? root : resolvePath(root, filePath);
    }

    function evidenceOf({ entry, file, held }: FileOwner, root: string): FileEvidence {
      if (excluded.has(entry)) {
        return "none";
      }
      if (held) {
        return "verified";
      }
      const listed = entry.detail.files[file];
      if (!listed) {
        return "none";
      }
      const recorded = recordedOf.get(entry) ?? recordedFiles(entry);
      recordedOf.set(entry, recorded);
      return fileEvidence(entry, listed, recorded.get(listed.path), resolvePath(root, listed.path));
    }

    function ownerOf(path: string, accepted: (evidence: FileEvidence) => boolean) {
      const name = foldedPath(path);
      let folder = name;
      while (dirname(folder) !== folder) {
        folder = dirname(folder);
        for (const { owners, root } of claimedRoots.get(folder) ?? []) {
          const owner = owners
            .get(relative(folder, name))
            ?.find((candidate) => accepted(evidenceOf(candidate, root)));
          if (owner) {
            return owner.entry;
          }
        }
      }
    }

    function get(path: string) {
      return ownerOf(path, (evidence) => evidence === "verified" || evidence === "unreadable");
    }

    function keys() {
      return [...claimedRoots].flatMap(([folder, claims]) =>
        claims.flatMap(({ owners, root }) =>
          [...owners].flatMap(([name, candidates]) =>
            candidates.some((candidate) => evidenceOf(candidate, root) !== "none")
              ? [resolvePath(folder, name)]
              : [],
          ),
        ),
      );
    }

    return {
      get,
      has: (path) => get(path) !== undefined,
      key,
      keys,
      unconfirmed: (path) => ownerOf(path, (evidence) => evidence === "changed"),
    } satisfies StorageReservations;
  }

  function libraryFiles() {
    reconcile();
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

  return { libraryFiles, storageReservations };
}

export type StoragePaths = ReturnType<typeof storagePaths>;
