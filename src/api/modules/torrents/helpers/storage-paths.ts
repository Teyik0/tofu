import { createHash } from "node:crypto";
import {
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
} from "node:fs";
import { access, readdir } from "node:fs/promises";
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

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import { exactLstat, exactLstatSync, exactStats, sameIdentity, sameNumber } from "./file-identity";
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

function replacedFile(recorded: StoredFileIdentity | undefined, path: string, length: number) {
  const stored = exactLstatSync(path);
  if (!stored) {
    return false;
  }
  if (!recorded || stored.size > length) {
    return stored.size > length;
  }
  return recorded.complete
    ? !recordedFile(recorded, path)
    : !sameNumber(stored, recorded) || stored.size < recorded.size;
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
  const stored = exactLstatSync(path);
  return stored
    ? {
        mark: `${stored.exactIno ?? stored.ino}:${stored.birthtimeMs}`,
        path,
        size: stored.size,
      }
    : null;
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
  const { openedFiles, placed, readOnly, storageClaimed, validateRetained } = entry;
  return !openedFiles || readOnly || !storageClaimed || validateRetained
    ? []
    : entry.detail.files.filter(
        (file) =>
          file.priority !== "skip" &&
          (file.progress !== 1 || placed?.[file.index] === false) &&
          foreignFile(entry, file),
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

const enginePartsHeaderBytes = 32;
const enginePartsFile = /^\.zigtorrent(?:-(?<owner>[0-9a-f]+))?\.parts$/u;
const oldPartsName = ".zigtorrent.parts";

export async function ownsPartsFile(path: string, id: string) {
  const header = await Effect.runPromise(
    Effect.tryPromise({
      catch: (cause) => cause,
      try: () => Bun.file(path).slice(4, 24).bytes(),
    }).pipe(Effect.catchIf(missingPath, () => Effect.succeed(null))),
  );
  return header !== null && Buffer.compare(header, Buffer.from(id, "hex")) === 0;
}

export function movesPartsFile({ detail }: Entry, partsPaths: string[]) {
  const shared = detail.files.some((file) => file.path.includes("/"));
  return partsPaths.some((path) => {
    const stored = lstatSync(path, { throwIfNoEntry: false });
    return stored !== undefined && (shared || stored.size > enginePartsHeaderBytes);
  });
}

export function enginePartsPath(savePath: string, id: string, path: string) {
  const [root = "", ...nested] = path.split("/");
  if (nested.length === 0) {
    const name = createHash("sha256").update(Buffer.from(id, "hex")).update(root).digest("hex");
    return join(savePath, `.zigtorrent-${name}.parts`);
  }
  return join(savePath, root, `.zigtorrent-${id}.parts`);
}

export function entryPartsPath({ detail }: Entry, folder: string) {
  const [first] = detail.files;
  return first ? enginePartsPath(folder, detail.id, first.path) : null;
}

function oldPartsPath({ detail }: Entry, folder: string) {
  const [root, ...nested] = detail.files[0]?.path.split("/") ?? [];
  return root && nested.length > 0 ? join(folder, root, oldPartsName) : null;
}

export async function ownPartsPath(entry: Entry, folder: string) {
  const path = [entryPartsPath(entry, folder), oldPartsPath(entry, folder)].find(
    (candidate) => candidate !== null && existsSync(candidate),
  );
  return path && (await ownsPartsFile(path, entry.detail.id)) ? path : null;
}

export async function enginePartsFiles(savePath: string, id: string, paths: string[]) {
  const listed = await Promise.all(
    parentDirectories(savePath, paths, true)
      .filter((folder) => existsSync(folder))
      .map(async (folder) => (await readdir(folder)).map((name) => ({ folder, name }))),
  );
  const owned = await Promise.all(
    listed
      .flat()
      .filter(({ name }) => {
        const owner = name.match(enginePartsFile)?.groups?.owner;
        return enginePartsFile.test(name) && (owner?.length !== id.length || owner === id);
      })
      .map(async ({ folder, name }) => {
        const path = join(folder, name);
        return (await ownsPartsFile(path, id)) ? [path] : [];
      }),
  );
  return owned.flat();
}

const caseInsensitive = process.platform === "darwin" || process.platform === "win32";

function foldedName(path: string) {
  return path.normalize("NFC").toLowerCase().toUpperCase().normalize("NFC");
}

export function foldedPath(path: string) {
  return caseInsensitive ? foldedName(path) : path;
}

function sameFile(first: string, second: string) {
  const [one, other] = [first, second].map(exactLstatSync);
  return one !== undefined && other !== undefined && sameIdentity(one, other);
}

function canonicalFolder(folder: string) {
  const real = Effect.runSync(Effect.result(Effect.try(() => realpathSync.native(folder))));
  return Result.isSuccess(real) ? real.success : folder;
}

function canonicalFile(path: string) {
  return join(canonicalFolder(dirname(path)), basename(path));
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

function keysByName(paths: Iterable<string>) {
  const names = new Map<string, string[]>();
  for (const key of caseInsensitive ? [] : paths) {
    const name = foldedName(key);
    const keys = names.get(name);
    if (keys) {
      keys.push(key);
    } else {
      names.set(name, [key]);
    }
  }
  return names;
}

function sameDirectoryEntry(path: string, other: string) {
  if (!sameFile(path, other)) {
    return false;
  }
  if (lstatSync(path).nlink === 1) {
    return true;
  }
  const folder = dirname(path);
  if (!sameFile(folder, dirname(other))) {
    return false;
  }
  const [name, otherName] = [basename(path), basename(other)];
  const listed = new Set(readdirSync(folder));
  return name === otherName || !(listed.has(name) && listed.has(otherName));
}

export function sameFileKeys(shared: StorageReservations) {
  const names = keysByName(shared.keys());
  return (key: string) => [
    key,
    ...(names.get(foldedName(key)) ?? []).filter((other) => other !== key && sameFile(key, other)),
  ];
}

function ownedKeys(entry: Entry, folder: string) {
  const partsPaths = [
    entryPartsPath(entry, folder),
    entry.oldPartsFile === false ? null : oldPartsPath(entry, folder),
  ].filter((path) => path !== null);
  return [...entry.detail.files.map(({ path }) => path), ...partsPaths].map((path) =>
    foldedPath(resolvePath(folder, path)),
  );
}

type KnownClaim = ReturnType<typeof claimOf>;

function claimOf(entry: Entry) {
  return {
    canonicalPath: entry.storageRoot?.canonicalPath,
    entry,
    filePaths: entry.filePaths,
    files: entry.detail.files,
    oldPartsFile: entry.oldPartsFile,
    otherClaim: entry.otherClaim,
    savePath: entry.detail.savePath,
    storageClaimed: entry.storageClaimed,
  };
}

function sameClaims(before: KnownClaim[], after: KnownClaim[]) {
  return (
    before.length === after.length &&
    before.every((claim, index) => {
      const current = after[index];
      return (
        current !== undefined &&
        claim.entry === current.entry &&
        claim.savePath === current.savePath &&
        claim.storageClaimed === current.storageClaimed &&
        claim.canonicalPath === current.canonicalPath &&
        claim.otherClaim === current.otherClaim &&
        claim.filePaths === current.filePaths &&
        claim.oldPartsFile === current.oldPartsFile &&
        (claim.files === current.files ||
          (claim.files.length === current.files.length &&
            claim.files.every(({ path }, file) => path === current.files[file]?.path)))
      );
    })
  );
}

const unavailableStorageCodes = new Set(["ENOENT", "EACCES", "EPERM", "ENODEV", "EIO"]);

/** Physical file ownership keys shared by every torrent that claims its storage. */
export function storagePaths(ctx: EngineContext) {
  const { options, state } = ctx;
  const journals = new Map<string, { id: string; path: string }[]>();
  let known: {
    claims: KnownClaim[];
    files: Map<string, Entry>;
    names?: Map<string, string[]>;
  } | null = null;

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
          ) ?? realpathSync.native(savePath),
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

  function journalReservations(excluded: Set<Entry>) {
    const reserved = new Map<string, Entry>();
    const folders = new Map<string, string>();
    for (const { id, path } of [...journals.values()].flat()) {
      const entry = state.entries.get(id);
      if (entry && !excluded.has(entry)) {
        const folder = folders.get(dirname(path)) ?? canonicalFolder(dirname(path));
        folders.set(dirname(path), folder);
        reserved.set(foldedPath(path), entry);
        reserved.set(foldedPath(join(folder, basename(path))), entry);
      }
    }
    return reserved;
  }

  function reserveJournal(operationId: string, files: { id: string; path: string }[]) {
    journals.set(operationId, files);
  }

  function releaseJournal(operationId: string) {
    journals.delete(operationId);
  }

  async function adoptPartsFile(entry: Entry) {
    const folder = realFolder(entry);
    const old = oldPartsPath(entry, folder);
    const own = entryPartsPath(entry, folder);
    if (!(old && own && existsSync(old)) || existsSync(own)) {
      return false;
    }
    const { detail, hold, locating, moving } = entry;
    const adopted = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: async () => {
            if (!(await ownsPartsFile(old, detail.id))) {
              return true;
            }
            const unsettled = [...journals.values()].flat().some(({ id }) => id === detail.id);
            if (hold || locating || moving || unsettled || existsSync(own)) {
              return false;
            }
            renameSync(old, own);
            return true;
          },
        }),
      ),
    );
    if (Result.isFailure(adopted)) {
      logOperation("warn", {
        component: "storage",
        context: { path: old, torrentId: detail.id },
        dataDir: options.dataDir,
        error: adopted.failure,
        operation: "rename-parts-file",
      });
      return true;
    }
    return !adopted.success;
  }

  function storageReservations(excluded: Set<Entry>) {
    const reserved = journalReservations(excluded);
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

  function ownedFiles() {
    const claims = [...state.entries.values()].map(claimOf);
    if (known && sameClaims(known.claims, claims)) {
      known.claims = claims;
      return known.files;
    }
    const files = new Map<string, Entry>();
    const reachable = new Map<string, string>();
    const own = (entry: Entry, savePath: string, keysIn: (folder: string) => string[]) => {
      const root = reachable.get(savePath) ?? reachableRoot(savePath) ?? savePath;
      reachable.set(savePath, root);
      for (const folder of new Set([savePath, root, entry.storageRoot?.canonicalPath ?? root])) {
        for (const key of keysIn(folder)) {
          if (entry.storageClaimed || !files.has(key)) {
            files.set(key, entry);
          }
        }
      }
    };
    for (const entry of state.entries.values()) {
      own(entry, entry.detail.savePath, (folder) => ownedKeys(entry, folder));
      for (const { paths, savePath } of entry.otherClaim ? [entry.otherClaim] : []) {
        own(entry, savePath, (folder) =>
          paths.map((path) => foldedPath(resolvePath(folder, path))),
        );
      }
    }
    known = { claims, files };
    return files;
  }

  function libraryFiles() {
    const files = ownedFiles();
    const get = (path: string) =>
      files.get(foldedPath(path)) ?? files.get(foldedPath(canonicalFile(path)));
    return { get, has: (path: string) => get(path) !== undefined };
  }

  function pathClaimed(path: string) {
    if (libraryFiles().has(path)) {
      return true;
    }
    const names = known?.names ?? keysByName(ownedFiles().keys());
    if (known) {
      known.names = names;
    }
    const file = canonicalFile(path);
    return (names.get(foldedName(file)) ?? []).some((key) => sameDirectoryEntry(file, key));
  }

  return {
    adoptPartsFile,
    claimed: pathClaimed,
    libraryFiles,
    releaseJournal,
    reserveJournal,
    storageKey,
    storageReservations,
  };
}

export type StoragePaths = ReturnType<typeof storagePaths>;
