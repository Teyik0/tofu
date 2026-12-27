import type { Stats } from "node:fs";
import { createReadStream, createWriteStream, existsSync, lstatSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rename as replaceFile, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { pipeline } from "node:stream/promises";

import { eq } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import type * as v from "valibot";

import { operationReceipts, torrentDestinations } from "../../../../db/schema";
import type {
  Destination,
  DestinationInput,
  DestinationPresentation,
} from "../../destinations/model";
import type { torrentOrganizationSchema, TorrentRenameInput } from "../model";
import type { EngineContext, Entry } from "./entries";
import { entryStatus } from "./entries";
import type { TorrentPersistence } from "./persistence";
import { localName } from "./projection";
import type { TorrentQueue } from "./queue";
import { pruneRenameDirectories, renamedPaths } from "./renames";
import type { StorageIdentity } from "./storage";
import { storageFailure, storageRoot } from "./storage";
import type { StorageInspection } from "./storage-inspection";
import type { StoragePaths } from "./storage-paths";
import {
  enginePartsFiles,
  enginePartsPath,
  missingPath,
  ownsPartsFile,
  parentDirectories,
  storagePath,
  storedFile,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";
import type { FileStats } from "./types";

interface RelocatedFile {
  source: string;
  staged: string;
  target: string;
}

type JournaledFile = RelocatedFile & {
  dev: number;
  ino: number;
  mtimeMs: number;
  published?: { ino: number; mtimeMs: number };
  sha256?: string;
  size: number;
};

interface PartsFile {
  id: string;
  path: string;
}

interface MoveJournal {
  committed: boolean;
  directories?: string[];
  files: JournaledFile[];
  leftovers?: PartsFile[];
  rollbackDirectories?: string[];
  roots?: { identity: StorageIdentity; path: string }[];
  staging: string;
}

interface MoveOptions {
  completion?: AbortSignal;
  entries: Entry[];
  organization?: v.InferOutput<typeof torrentOrganizationSchema>;
  rename?: {
    filePaths: Record<string, string>;
    localPaths: ReadonlyMap<string, string>;
    directories: string[];
    rollbackDirectories: string[];
  };
  updateDestination?: boolean;
}

/** Progress of a running move, read by its cleanup and rollback. */
interface MoveProgress {
  committed: boolean;
  files: RelocatedFile[];
  journalId: string | null;
  leftovers: PartsFile[];
  running: Entry[];
  staging: string | null;
}

const copyChunkBytes = 4 * 1024 * 1024;

const moveMessages: Record<string, string> = {
  EACCES: "Permission denied while moving files",
  EDQUOT: "Not enough space in the destination folder",
  EEXIST: "A file already exists in the destination folder",
  EIO: "A drive failed to read or store the files correctly",
  ENOSPC: "Not enough space in the destination folder",
  EPERM: "Permission denied while moving files",
};

function moveErrorCode(cause: unknown) {
  return cause instanceof Error && "code" in cause ? String(cause.code) : "";
}

function moveError(cause: unknown) {
  const message = moveMessages[moveErrorCode(cause)] ?? "Unable to move files";
  return problem(409, { detail: `${message}. The original files are preserved.` });
}

async function syncPath(path: string, flags: "r" | "r+") {
  await using handle = await open(path, flags);
  await handle.sync();
}

async function fileDigest(path: string, signal?: AbortSignal) {
  const hasher = new Bun.CryptoHasher("sha256");
  await pipeline(
    createReadStream(path, { highWaterMark: copyChunkBytes }),
    async (chunks: AsyncIterable<Uint8Array>) => {
      for await (const chunk of chunks) {
        hasher.update(chunk);
      }
    },
    { signal },
  );
  return hasher.digest("hex");
}

async function copyVerified(source: string, staged: string, signal?: AbortSignal) {
  const hasher = new Bun.CryptoHasher("sha256");
  await pipeline(
    createReadStream(source, { highWaterMark: copyChunkBytes }),
    async function* hashed(chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        hasher.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(staged, { flags: "wx" }),
    { signal },
  );
  await syncPath(staged, "r+");
  const sha256 = hasher.digest("hex");
  if ((await fileDigest(staged, signal)) !== sha256) {
    throw Object.assign(new Error("The copied file differs from its source"), { code: "EIO" });
  }
  return sha256;
}

async function hardLinkFailure(existing: string, path: string) {
  const linked = await Effect.runPromise(
    Effect.result(Effect.tryPromise({ catch: (cause) => cause, try: () => link(existing, path) })),
  );
  return Result.isFailure(linked) ? { cause: linked.failure } : null;
}

async function stageFile(
  file: JournaledFile & { nlink: number },
  targetDevice: number,
  options: MoveOptions | undefined,
): Promise<JournaledFile> {
  if (
    (options?.rename || (file.dev === targetDevice && file.nlink === 1)) &&
    (await hardLinkFailure(file.source, file.staged)) === null
  ) {
    return file;
  }
  return { ...file, sha256: await copyVerified(file.source, file.staged, options?.completion) };
}

async function replaceReservedName(file: JournaledFile) {
  const reserved = await open(file.target, "wx");
  await reserved.close();
  const current = await lstat(file.target);
  if (!current.isFile() || current.size > 0) {
    throw Object.assign(new Error("Another file took the destination name"), { code: "EEXIST" });
  }
  await replaceFile(file.staged, file.target);
}

async function publishFile(file: JournaledFile): Promise<JournaledFile> {
  await mkdir(dirname(file.target), { recursive: true });
  const refused = await hardLinkFailure(file.staged, file.target);
  if (refused === null) {
    return file;
  }
  if (file.sha256 === undefined || moveErrorCode(refused.cause) === "EEXIST") {
    throw refused.cause;
  }
  await replaceReservedName(file);
  const { ino, mtimeMs } = await lstat(file.target);
  return { ...file, published: { ino, mtimeMs } };
}

/** Publishes staged copies on the same volume without overwriting any file. */
async function publishMove(files: JournaledFile[]) {
  const results = await Promise.allSettled(files.map(publishFile));
  return results.map((result) => {
    if (result.status === "rejected") {
      throw result.reason;
    }
    return result.value;
  });
}

/** The file's identity, or null once the journaled path no longer exists. */
async function journaledFile(path: string) {
  return await Effect.runPromise(
    Effect.tryPromise({ catch: (cause) => cause, try: () => lstat(path) }).pipe(
      Effect.catchIf(missingPath, () => Effect.succeed(null)),
    ),
  );
}

function sameInode(left: Stats, right: Stats | null) {
  return left.ino !== 0 && left.dev === right?.dev && left.ino === right.ino;
}

async function sameContent(file: JournaledFile, path: string, current: Stats) {
  return (
    file.sha256 !== undefined &&
    current.isFile() &&
    current.size === file.size &&
    (await fileDigest(path)) === file.sha256
  );
}

async function targetRetained(file: JournaledFile) {
  const [target, staged] = await Promise.all([
    journaledFile(file.target),
    journaledFile(file.staged),
  ]);
  if (!target?.isFile() || target.size !== file.size) {
    return false;
  }
  return (
    sameInode(target, staged) ||
    (target.ino === file.published?.ino && target.mtimeMs === file.published.mtimeMs) ||
    (await sameContent(file, file.target, target))
  );
}

async function targetPublishedByMove(file: JournaledFile, current: Stats) {
  if (file.sha256 === undefined) {
    return sameInode(current, await journaledFile(file.staged));
  }
  return (
    (current.isFile() && current.size === 0) || (await sameContent(file, file.target, current))
  );
}

/** Reconciles one journaled file, removing only the copy whose inode the move owns. */
async function reconcileMovedFile(journal: MoveJournal, file: JournaledFile) {
  const path = journal.committed ? file.source : file.target;
  const current = await journaledFile(path);
  if (!current) {
    return;
  }
  if (!journal.committed) {
    if (await targetPublishedByMove(file, current)) {
      await rm(path);
    }
    return;
  }
  if (!(await targetRetained(file))) {
    return problem(409, {
      detail: "The renamed or moved destination changed. The original source was preserved",
    });
  }
  const unchanged =
    current.ino === file.ino && current.size === file.size && current.mtimeMs === file.mtimeMs;
  if (!(unchanged || (await sameContent(file, path, current)))) {
    return problem(409, {
      detail:
        "Files moved successfully, but an old source changed. It was preserved for owner review.",
    });
  }
  await rm(path);
}

/** Destination tabs, journaled file moves and renames between them. */
export function torrentMoves(
  ctx: EngineContext,
  parts: {
    paths: StoragePaths;
    persistence: TorrentPersistence;
    queue: TorrentQueue;
    storage: StorageInspection;
    telemetry: EngineTelemetry;
    transfers: TorrentTransfers;
  },
) {
  const { db, options: engineOptions, settings: engineSettings, state } = ctx;
  const { config, get, save, storeDestination, writeDestination } = parts.persistence;
  const { storageKey, storageReservations } = parts.paths;
  const { startTorrent } = parts.queue;
  const { inspectStorage } = parts.storage;
  const { changed, diskSpace } = parts.telemetry;
  const { cancelRanges, serial, stop } = parts.transfers;

  function finalFolder(entry: Entry) {
    return resolvePath(entry.detail.finalPath ?? entry.detail.savePath);
  }

  async function prepareDestination(path: string) {
    const bound = [...state.entries.values()].flatMap((entry) => {
      const identity = entry.detail.finalPath === null ? entry.storageRoot : entry.finalRoot;
      return identity && finalFolder(entry) === resolvePath(path) ? [identity] : [];
    });
    if (!bound.length) {
      await mkdir(path, { recursive: true });
      return;
    }
    // A bound folder must still be the volume its torrents were written to.
    const root = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const observed = yield* Effect.tryPromise({
            catch: (cause) => cause,
            try: () => storageRoot(path, null),
          });
          if (
            !bound.some(
              (identity) => identity.dev === observed.dev && identity.ino === observed.ino,
            )
          ) {
            yield* Effect.tryPromise({
              catch: (cause) => cause,
              try: () => storageRoot(path, bound[0] ?? null),
            });
          }
        }),
      ),
    );
    if (Result.isFailure(root)) {
      return problem(409, {
        detail: storageFailure(root.failure, [], {
          dataDir: engineOptions.dataDir,
          expected: bound[0],
          savePath: path,
        }).message,
      });
    }
  }

  /** Resolves how a thread handles .torrent files, keeping each folder watched by one thread. */
  function torrentFileOptions(id: string | null, input: DestinationInput, downloadPath: string) {
    const current = id ? state.destinations.get(id) : undefined;
    let autoAddTorrentFilesSince = current?.autoAddTorrentFilesSince ?? null;
    if (input.autoAddTorrentFiles !== undefined) {
      autoAddTorrentFilesSince = input.autoAddTorrentFiles
        ? (autoAddTorrentFilesSince ?? Date.now())
        : null;
    }
    if (
      autoAddTorrentFilesSince !== null &&
      [...state.destinations.values()].some(
        (other) =>
          other.id !== id &&
          other.autoAddTorrentFilesSince !== null &&
          other.downloadPath === downloadPath,
      )
    ) {
      return problem(409, {
        detail: "Another thread already adds .torrent files from this folder",
      });
    }
    return {
      autoAddTorrentFilesSince,
      deleteTorrentFileAfterAdd:
        input.deleteTorrentFileAfterAdd === undefined
          ? (current?.deleteTorrentFileAfterAdd ?? null)
          : input.deleteTorrentFileAfterAdd,
    };
  }

  async function prepareIncompleteFolder(path: string | null | undefined) {
    if (!path) {
      return;
    }
    if (!isAbsolute(path)) {
      return problem(400, {
        detail: "The folder for incomplete downloads must be an absolute path",
      });
    }
    const created = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: () => mkdir(resolvePath(path), { recursive: true }),
        }),
      ),
    );
    if (Result.isFailure(created)) {
      return problem(409, {
        detail:
          "The folder for incomplete downloads cannot be created. Check its drive and permissions.",
      });
    }
  }

  /** Runs a move as the destination operation that other storage changes wait for. */
  async function reserveMove(destination: Destination, options?: MoveOptions) {
    while (state.destinationOperation) {
      // biome-ignore lint/performance/noAwaitInLoops: A completed download may be moving, and another caller may reserve the next move first.
      await Promise.allSettled([state.destinationOperation]);
    }
    if (state.movingDestinations.size > 0) {
      return problem(409, { detail: "A move is already in progress for this tab" });
    }
    const operation = moveDestination(destination, options);
    state.destinationOperation = operation;
    using reservation = new DisposableStack();
    reservation.defer(() => {
      state.destinationOperation = null;
    });
    return await operation;
  }

  /** Refuses a tab change while shared data or another move is running, or for invalid input. */
  function destinationInputProblem(id: string | null, input: DestinationInput) {
    if (state.reuseTransition) {
      return problem(409, { detail: "Wait for shared data verification to finish" });
    }
    if (!(input.name.trim() && isAbsolute(input.downloadPath))) {
      return problem(400, { detail: "Enter a name and an absolute folder path" });
    }
    if (id && !state.destinations.has(id)) {
      return problem(404, { detail: "Tab not found" });
    }
    if (state.movingDestinations.size > 0) {
      return problem(409, { detail: "A move is already in progress for this tab" });
    }
  }

  /** The saved tab for the input, keeping the presentation that the input omits. */
  function destinationRecord(
    id: string,
    input: DestinationInput,
    downloadPath: string,
    fileOptions: Pick<Destination, "autoAddTorrentFilesSince" | "deleteTorrentFileAfterAdd">,
  ): Destination {
    const previous = state.destinations.get(id);
    return {
      autoAddTorrentFilesSince: fileOptions.autoAddTorrentFilesSince,
      deleteTorrentFileAfterAdd: fileOptions.deleteTorrentFileAfterAdd,
      downloadPath,
      icon: input.icon ?? previous?.icon ?? "folder",
      id,
      incompletePath:
        input.incompletePath === undefined
          ? (previous?.incompletePath ?? null)
          : input.incompletePath && resolvePath(input.incompletePath),
      name: input.name.trim(),
      pinned: input.pinned ?? previous?.pinned ?? false,
    };
  }

  /** Saves a tab whose torrents stay where they are, once its folder is ready. */
  async function storeDestinationInput(
    id: string | null,
    input: DestinationInput,
    downloadPath: string,
    fileOptions: Pick<Destination, "autoAddTorrentFilesSince" | "deleteTorrentFileAfterAdd">,
  ) {
    const prepared = await prepareDestination(downloadPath);
    if (prepared instanceof ElysiaStatus) {
      return prepared;
    }
    if (id && !state.destinations.has(id)) {
      return problem(404, { detail: "Tab not found" });
    }
    if (state.movingDestinations.size > 0) {
      return problem(409, { detail: "A move is already in progress for this tab" });
    }
    const destination = storeDestination(
      destinationRecord(id ?? crypto.randomUUID(), input, downloadPath, fileOptions),
    );
    if (destination.id === "default") {
      engineSettings.downloadPath = destination.downloadPath;
      config("settings", engineSettings);
      await diskSpace();
    }
    return destination;
  }

  async function saveDestination(id: string | null, input: DestinationInput) {
    const invalid = destinationInputProblem(id, input);
    if (invalid) {
      return invalid;
    }
    const downloadPath = resolvePath(input.downloadPath);
    const fileOptions = torrentFileOptions(id, input, downloadPath);
    if (fileOptions instanceof ElysiaStatus) {
      return fileOptions;
    }
    const incomplete = await prepareIncompleteFolder(input.incompletePath);
    if (incomplete instanceof ElysiaStatus) {
      return incomplete;
    }
    const autoManaged = [...state.entries.values()].filter(
      (entry) => entry.detail.autoManaged && (entry.detail.categoryId ?? "default") === id,
    );
    if (
      id &&
      (input.moveFiles || autoManaged.some((entry) => finalFolder(entry) !== downloadPath))
    ) {
      const destination = destinationRecord(id, input, downloadPath, fileOptions);
      const result = await reserveMove(
        destination,
        input.moveFiles ? undefined : { entries: autoManaged },
      );
      if (result instanceof ElysiaStatus) {
        return result;
      }
      return destination;
    }
    return await storeDestinationInput(id, input, downloadPath, fileOptions);
  }

  function updateDestinationPresentation(id: string, input: DestinationPresentation) {
    const destination = state.destinations.get(id);
    if (!destination) {
      return problem(404, { detail: "Tab not found" });
    }
    if (state.movingDestinations.size > 0) {
      return problem(409, { detail: "Wait for the move to finish before editing a tab" });
    }
    return storeDestination({
      ...destination,
      icon: input.icon ?? destination.icon,
      pinned: input.pinned ?? destination.pinned,
    });
  }

  /** The organization each affected torrent keeps once a tab is removed. */
  function reassignedEntries(id: string, removed: string) {
    const reassigned = [...state.entries.values()].filter(
      (entry) =>
        entry.detail.destinationId === removed ||
        entry.detail.categoryId === removed ||
        (id === "default" &&
          (entry.detail.categoryId === "default" ||
            (entry.detail.categoryId === null && entry.detail.autoManaged))),
    );
    return reassigned.map((entry) => {
      const categoryRemoved =
        entry.detail.categoryId === id ||
        (id === "default" && entry.detail.categoryId === null && entry.detail.autoManaged);
      let { categoryId } = entry.detail;
      if (categoryRemoved) {
        categoryId = null;
      } else if (id === "default" && categoryId === removed) {
        categoryId = "default";
      }
      return {
        detail: {
          ...entry.detail,
          autoManaged: categoryRemoved ? false : entry.detail.autoManaged,
          categoryId,
          destinationId:
            entry.detail.destinationId === removed ? "default" : entry.detail.destinationId,
        },
        entry,
      };
    });
  }

  async function removeDestination(id: string) {
    if (state.reuseTransition) {
      return problem(409, { detail: "Wait for shared data verification to finish" });
    }
    if (!state.destinations.has(id)) {
      return problem(404, { detail: "Tab not found" });
    }
    if (state.movingDestinations.size > 0) {
      return problem(409, { detail: "Wait for the move to finish before deleting a tab" });
    }
    // Torrents, rules and preferences fall back to the "default" ID, so deleting that tab moves
    // the next tab into the default slot and removes the next tab's former ID instead.
    const removed =
      id === "default" ? [...state.destinations.keys()].find((key) => key !== "default") : id;
    const successor = removed === undefined ? undefined : state.destinations.get(removed);
    if (!(removed && successor)) {
      return problem(409, { detail: "At least one tab is required" });
    }
    const changes = reassignedEntries(id, removed);
    db.transaction((tx) => {
      for (const change of changes) {
        save({ ...change.entry, detail: change.detail }, tx);
      }
      if (id === "default") {
        writeDestination({ ...successor, id: "default" }, tx);
        config("settings", { ...engineSettings, downloadPath: successor.downloadPath }, tx);
      }
      tx.delete(torrentDestinations).where(eq(torrentDestinations.id, removed)).run();
    });
    for (const change of changes) {
      Object.assign(change.entry.detail, change.detail);
    }
    if (id === "default") {
      state.destinations.set("default", { ...successor, id: "default" });
      engineSettings.downloadPath = successor.downloadPath;
    }
    state.destinations.delete(removed);
    changed("state");
    if (id === "default") {
      await diskSpace();
    }
    return { ok: true, removed };
  }

  /** Refuses moving a torrent that is gone, verifying, without metadata or in error. */
  function entryMoveConflict(entry: Entry) {
    if (state.entries.get(entry.detail.id) !== entry) {
      return problem(404, { detail: "Torrent not found" });
    }
    const status = entryStatus(entry);
    const name = localName(entry.detail.files, entry.detail.name);
    if (
      status === "checking" ||
      entry.verifying ||
      (entry.torrent?.metadata && !entry.torrent.ready)
    ) {
      return problem(409, {
        detail: `${name} is being verified. Try again after verification completes.`,
      });
    }
    if (!entry.metadata || status === "metadata") {
      return problem(409, {
        detail: `The metadata for ${name} is not available yet.`,
      });
    }
    if (entry.detail.error) {
      return problem(409, {
        detail: `Unable to move ${name} : ${entry.detail.error}`,
      });
    }
  }

  function validateMove(entries: Entry[]) {
    if (state.reuseTransition) {
      return problem(409, { detail: "Wait for shared data verification to finish" });
    }
    if (state.networkOperation) {
      return problem(409, { detail: "Wait for the network change to finish before moving files" });
    }
    for (const entry of entries) {
      const conflict = entryMoveConflict(entry);
      if (conflict) {
        return conflict;
      }
    }
  }

  /** The source and target of one file and their ownership keys. */
  function plannedFile(
    entry: Entry,
    file: FileStats,
    downloadPath: string,
    renamed?: ReadonlyMap<string, string>,
  ) {
    const source = storagePath(entry.detail.savePath, file.path);
    if (source instanceof ElysiaStatus) {
      return source;
    }
    const sourceKey = storageKey(entry.detail.savePath, file.path);
    if (sourceKey instanceof ElysiaStatus) {
      return sourceKey;
    }
    const nextPath = renamed?.get(file.path) ?? file.path;
    const target = storagePath(downloadPath, nextPath);
    if (target instanceof ElysiaStatus) {
      return target;
    }
    const targetKey = storageKey(downloadPath, nextPath);
    if (targetKey instanceof ElysiaStatus) {
      return targetKey;
    }
    return { file, source, sourceKey, target, targetKey };
  }

  /** Source and target ownership keys of each file that the move relocates. */
  function plannedFiles(
    entries: Entry[],
    downloadPath: string,
    renamed?: ReadonlyMap<string, string>,
  ) {
    const planned: Extract<ReturnType<typeof plannedFile>, { file: FileStats }>[] = [];
    for (const entry of entries) {
      for (const file of entry.detail.files) {
        const item = plannedFile(entry, file, downloadPath, renamed);
        if (item instanceof ElysiaStatus) {
          return item;
        }
        if (renamed && item.sourceKey === item.targetKey) {
          continue;
        }
        planned.push(item);
      }
    }
    return planned;
  }

  /** Checks that the source file exists intact and that the move will not overwrite a target. */
  async function plannedCopy(
    { file, source, target }: { file: FileStats; source: string; target: string },
    staged: string,
    inPartsFile: boolean,
  ) {
    const [existing, stored] = await Promise.all([storedFile(target), storedFile(source)]);
    if (existing) {
      return problem(409, {
        detail: `A file already exists in the destination folder : ${target}. It will not be overwritten.`,
      });
    }
    if (!stored) {
      if (inPartsFile || (file.priority === "skip" && file.progress !== 1)) {
        return null;
      }
      if ((file.downloaded ?? 0) > 0 || (file.progress === 1 && file.length > 0)) {
        return problem(404, {
          detail: `The downloaded file is no longer present : ${source}. Restore it or verify the torrent before retrying.`,
        });
      }
      return null;
    }
    if (!stored.isFile()) {
      return problem(409, { detail: `This path is not a file : ${source}` });
    }
    if (stored.size < (file.downloaded ?? 0)) {
      return problem(409, {
        detail: `The downloaded file was modified or truncated : ${source}. Verify the torrent before moving it.`,
      });
    }
    return { source, staged, target };
  }

  /** The first file whose target is reserved, repeated, or another file's source. */
  function conflictingFile(
    planned: { file: FileStats; sourceKey: string; targetKey: string }[],
    reserved: (path: string) => boolean,
  ) {
    const sources = new Set(planned.map((item) => item.sourceKey));
    const targets = new Set<string>();
    for (const item of planned) {
      if (
        reserved(item.sourceKey) ||
        reserved(item.targetKey) ||
        targets.has(item.targetKey) ||
        sources.has(item.targetKey)
      ) {
        return item;
      }
      targets.add(item.targetKey);
    }
  }

  async function plannedPartsFiles(
    { detail, filePaths }: Entry,
    downloadPath: string,
    staging: string,
    renaming: MoveOptions["rename"],
  ) {
    const found = await enginePartsFiles(
      detail.savePath,
      detail.id,
      detail.files.map((file) => file.path),
    );
    const [first] = detail.files;
    const written = detail.files.every(
      (file) =>
        file.length === 0 ||
        (file.progress === 1 && existsSync(join(detail.savePath, ...file.path.split("/")))),
    );
    if (written || !first || found.length === 0) {
      return {
        files: [],
        found: found.length > 0,
        leftovers: found.map((path) => ({ id: detail.id, path })),
      };
    }
    const partsPath = (folder: string, path: string, mapping: Record<string, string>) =>
      enginePartsPath(folder, detail.id, path, Object.keys(mapping).length > 0);
    const current = partsPath(detail.savePath, first.path, filePaths);
    const source = found.includes(current) ? current : (found[0] ?? current);
    const target = partsPath(
      downloadPath,
      renaming?.localPaths.get(first.path) ?? first.path,
      renaming?.filePaths ?? filePaths,
    );
    await Promise.all(
      found.filter((path) => path !== source).map((path) => rm(path, { force: true })),
    );
    return {
      files:
        target === source
          ? []
          : [{ source, staged: join(staging, `${detail.id}-${basename(source)}`), target }],
      found: true,
      leftovers: [],
    };
  }

  async function planMove(
    entries: Entry[],
    downloadPath: string,
    staging: string,
    renaming: MoveOptions["rename"],
  ) {
    const renamed = renaming?.localPaths;
    const reserved = storageReservations(new Set(entries));
    if (reserved instanceof ElysiaStatus) {
      return reserved;
    }
    const insensitiveRename =
      renamed !== undefined && (process.platform === "darwin" || process.platform === "win32");
    const folded = (path: string) =>
      insensitiveRename ? path.normalize("NFC").toLowerCase() : path;
    const reservedNames = insensitiveRename ? new Set([...reserved].map(folded)) : reserved;
    const planned = plannedFiles(entries, downloadPath, renamed);
    if (planned instanceof ElysiaStatus) {
      return planned;
    }
    const conflict = conflictingFile(planned, (path) => reservedNames.has(folded(path)));
    if (conflict) {
      return problem(409, {
        detail: `The file ${conflict.file.path} is already used by another torrent. Choose another folder.`,
      });
    }
    const partsFiles = await Promise.all(
      entries.map((entry) => plannedPartsFiles(entry, downloadPath, staging, renaming)),
    );
    const partial = new Set(
      entries.flatMap(({ detail, storageFiles }, index) => {
        const recorded = new Set(storageFiles.map((file) => file.path));
        return partsFiles[index]?.found
          ? detail.files.filter((file) => file.priority === "skip" || !recorded.has(file.path))
          : [];
      }),
    );
    const files = await Promise.all(
      planned.map((item, index) =>
        plannedCopy(item, join(staging, String(index)), partial.has(item.file)),
      ),
    );
    const resolved: RelocatedFile[] = [];
    for (const file of files) {
      if (file instanceof ElysiaStatus) {
        return file;
      }
      if (file) {
        resolved.push(file);
      }
    }
    return {
      files: [...resolved, ...partsFiles.flatMap((item) => item.files)],
      leftovers: partsFiles.flatMap((item) => item.leftovers),
    };
  }

  /** Reconcile a persisted move using inode ownership before removing any old or published copy. */
  async function finishMoveJournal(id: string) {
    const receipt = db.select().from(operationReceipts).where(eq(operationReceipts.id, id)).get();
    if (receipt?.status !== "pending") {
      return;
    }
    const journal = JSON.parse(receipt.result ?? "{}") as MoveJournal;
    const available = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: () =>
            Promise.all((journal.roots ?? []).map((root) => storageRoot(root.path, root.identity))),
        }),
      ),
    );
    if (Result.isFailure(available)) {
      return problem(409, {
        detail:
          "A drive used by this move is unavailable. Every file is preserved, and Tofu finishes the move once the drive is back.",
      });
    }
    const results = await Promise.all(
      journal.files.map((file) => reconcileMovedFile(journal, file)),
    );
    const failed = results.find((result) => result instanceof ElysiaStatus);
    if (failed) {
      return failed;
    }
    if (journal.committed) {
      await Promise.all(
        (journal.leftovers ?? []).map(async ({ id: owner, path }) => {
          if (existsSync(path) && (await ownsPartsFile(path, owner))) {
            await rm(path, { force: true });
          }
        }),
      );
    }
    await Effect.runPromise(
      pruneRenameDirectories(
        (journal.committed ? journal.directories : journal.rollbackDirectories) ?? [],
      ),
    );
    await rm(journal.staging, { force: true, recursive: true });
    db.update(operationReceipts)
      .set({ completedAt: Date.now(), status: journal.committed ? "done" : "failed" })
      .where(eq(operationReceipts.id, id))
      .run();
  }

  /** Captures what a failed move restores before its journal is committed. */
  function rollbackPoint(entries: Entry[], id: string, options?: MoveOptions) {
    const originals = new Map(
      entries.map((entry) => [
        entry,
        {
          files: entry.detail.files,
          filePaths: entry.filePaths,
          finalPath: entry.detail.finalPath,
          finalRoot: entry.finalRoot,
          moveError: entry.detail.moveError,
          organization: {
            autoManaged: entry.detail.autoManaged,
            categoryId: entry.detail.categoryId,
            destinationId: entry.detail.destinationId,
            tags: entry.detail.tags,
          },
          readOnly: entry.readOnly,
          root: entry.storageRoot,
          savePath: entry.detail.savePath,
          storageFiles: entry.storageFiles,
        },
      ]),
    );
    const originalDestination = state.destinations.get(id);
    const originalDefaultPath = engineSettings.downloadPath;
    return () => {
      for (const [entry, original] of originals) {
        entry.detail.savePath = original.savePath;
        entry.filePaths = original.filePaths;
        entry.detail.files = original.files;
        entry.detail.finalPath = original.finalPath;
        entry.detail.moveError = original.moveError;
        entry.finalRoot = original.finalRoot;
        if (options?.organization) {
          Object.assign(entry.detail, original.organization);
        }
        entry.storageRoot = original.root;
        entry.readOnly = original.readOnly;
        entry.storageFiles = original.storageFiles;
      }
      if (options?.updateDestination === false) {
        return;
      }
      if (originalDestination) {
        state.destinations.set(id, originalDestination);
      }
      engineSettings.downloadPath = originalDefaultPath;
    };
  }

  /** Stops the torrents, checks their sources and plans the staged copies. */
  const stageMove = Effect.fnUntraced(function* (
    downloadPath: string,
    entries: Entry[],
    move: MoveProgress,
    options?: MoveOptions,
  ) {
    yield* Effect.promise(() => Promise.allSettled(entries.map((entry) => entry.operation)));
    move.running = entries.filter(
      (entry) => !entry.paused && state.entries.get(entry.detail.id) === entry,
    );
    const invalid = validateMove(entries);
    if (invalid instanceof ElysiaStatus) {
      return invalid;
    }
    yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => Promise.all(entries.map((entry) => stop(entry))),
    });
    const inspectedSources = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () =>
        Promise.all(
          entries.map(async (entry) => {
            const inspected = await inspectStorage(entry);
            if (inspected instanceof ElysiaStatus) {
              return inspected;
            }
            if (entry.detail.storageIssue) {
              return problem(409, { detail: entry.detail.storageIssue.message });
            }
          }),
        ),
    });
    const invalidSource = inspectedSources.find((result) => result instanceof ElysiaStatus);
    if (invalidSource) {
      return invalidSource;
    }
    const prepared = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: async () => {
        if (options?.completion) {
          await mkdir(downloadPath, { recursive: true });
          return;
        }
        return await prepareDestination(downloadPath);
      },
    });
    if (prepared instanceof ElysiaStatus) {
      return prepared;
    }
    const staging = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => mkdtemp(join(downloadPath, ".tofu-move-")),
    });
    move.staging = staging;
    const planned = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => planMove(entries, downloadPath, staging, options?.rename),
    });
    if (planned instanceof ElysiaStatus) {
      return planned;
    }
    move.files = planned.files;
    move.leftovers = planned.leftovers;
  });

  function relocateEntry(
    entry: Entry,
    downloadPath: string,
    movedRoot: StorageIdentity,
    options: MoveOptions | undefined,
    organizationUpdate: object | undefined,
  ) {
    entry.detail.savePath = downloadPath;
    const renamed = options?.rename;
    if (renamed) {
      entry.filePaths = renamed.filePaths;
      entry.detail.files = entry.detail.files.map((file) => {
        const path = renamed.localPaths.get(file.path) ?? file.path;
        return { ...file, name: basename(path), path };
      });
    }
    Object.assign(entry.detail, organizationUpdate);
    entry.storageRoot = movedRoot;
    if (!renamed) {
      entry.readOnly = false;
      entry.detail.finalPath = null;
      entry.detail.moveError = null;
      entry.finalRoot = null;
    }
    entry.storageFiles = [];
  }

  function retargetEntry(
    entry: Entry,
    downloadPath: string,
    finalRoot: StorageIdentity,
    organizationUpdate: object | undefined,
  ) {
    entry.detail.finalPath = downloadPath;
    entry.detail.moveError = null;
    entry.finalRoot = finalRoot;
    Object.assign(entry.detail, organizationUpdate);
  }

  /** Journals, copies and publishes the staged files, then commits the new paths together. */
  const commitMove = Effect.fnUntraced(function* (
    destination: Destination,
    entries: Entry[],
    waiting: Entry[],
    move: MoveProgress,
    options?: MoveOptions,
  ) {
    const { id, downloadPath } = destination;
    const updateDestination = options?.updateDestination !== false;
    const updateDefault = id === "default" && updateDestination;
    const organizationUpdate = options?.organization
      ? { ...options.organization, destinationId: id }
      : undefined;
    const { files, leftovers } = move;
    const sourceIdentities = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () =>
        Promise.all(
          files.map(async (file) => {
            const stats = await lstat(file.source);
            return {
              ...file,
              dev: stats.dev,
              ino: stats.ino,
              mtimeMs: stats.mtimeMs,
              nlink: stats.nlink,
              size: stats.size,
            };
          }),
        ),
    });
    const movedRoot = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => storageRoot(downloadPath, null),
    });
    const sourceFolders = new Set(
      entries.map((entry) =>
        options?.completion ? dirname(entry.detail.savePath) : entry.detail.savePath,
      ),
    );
    const sourceRoots = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () =>
        Promise.all(
          [...sourceFolders].map(async (path) => ({
            identity: await storageRoot(path, null),
            path,
          })),
        ),
    });
    const moveId = `move:${crypto.randomUUID()}`;
    const journal = {
      committed: false,
      directories: options?.completion
        ? entries.flatMap((entry) =>
            parentDirectories(
              entry.detail.savePath,
              entry.detail.files.map((file) => file.path),
              true,
            ),
          )
        : (options?.rename?.directories ?? []),
      files: sourceIdentities as JournaledFile[],
      leftovers,
      rollbackDirectories: options?.rename?.rollbackDirectories ?? [],
      roots: [...sourceRoots, { identity: movedRoot, path: downloadPath }],
      staging: move.staging,
    };
    yield* Effect.try({
      catch: (cause) => cause,
      try: () =>
        db
          .insert(operationReceipts)
          .values({
            createdAt: Date.now(),
            id: moveId,
            kind: "move",
            result: JSON.stringify(journal),
            status: "pending",
            target: id,
          })
          .run(),
    });
    move.journalId = moveId;
    const copies = yield* Effect.forEach(
      sourceIdentities,
      (file) =>
        Effect.result(
          Effect.tryPromise({
            catch: (cause) => cause,
            try: () => stageFile(file, movedRoot.dev, options),
          }),
        ),
      { concurrency: 4 },
    );
    journal.files = [];
    for (const copy of copies) {
      if (Result.isFailure(copy)) {
        return yield* Effect.fail(copy.failure);
      }
      journal.files.push(copy.success);
    }
    yield* Effect.try({
      catch: (cause) => cause,
      try: () =>
        db
          .update(operationReceipts)
          .set({ result: JSON.stringify(journal) })
          .where(eq(operationReceipts.id, moveId))
          .run(),
    });
    journal.files = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => publishMove(journal.files),
    });
    if (process.platform !== "win32") {
      yield* Effect.promise(() =>
        Promise.allSettled(
          parentDirectories(
            downloadPath,
            files.map((file) => file.target),
            true,
          ).map((path) => syncPath(path, "r")),
        ),
      );
    }
    // Commit the journal, paths and organization together before removing any source.
    yield* Effect.try({
      catch: (cause) => cause,
      try: () =>
        db.transaction((tx) => {
          tx.update(operationReceipts)
            .set({ result: JSON.stringify({ ...journal, committed: true }) })
            .where(eq(operationReceipts.id, moveId))
            .run();
          for (const entry of entries) {
            relocateEntry(entry, downloadPath, movedRoot, options, organizationUpdate);
            save(entry, tx);
          }
          for (const entry of waiting.filter((item) => state.entries.has(item.detail.id))) {
            retargetEntry(entry, downloadPath, movedRoot, organizationUpdate);
            save(entry, tx);
          }
          if (updateDestination) {
            storeDestination(destination, tx);
          }
          if (updateDefault) {
            engineSettings.downloadPath = downloadPath;
            config("settings", engineSettings, tx);
          }
        }),
    });
    move.committed = true;
    changed("state");
    const reconciled = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => finishMoveJournal(moveId),
    });
    if (reconciled instanceof ElysiaStatus) {
      return reconciled;
    }
  });

  async function moveDestination(destination: Destination, options?: MoveOptions) {
    const { id, downloadPath } = destination;
    const relocated = options?.rename !== undefined || options?.completion !== undefined;
    const affected = (options?.entries ?? [...state.entries.values()]).filter(
      (entry) =>
        (options !== undefined || entry.detail.destinationId === id) &&
        (relocated || finalFolder(entry) !== downloadPath),
    );
    const entries = affected.filter((entry) => relocated || entry.detail.finalPath === null);
    const waiting = affected.filter((entry) => !entries.includes(entry));
    const invalid = validateMove(entries);
    if (invalid instanceof ElysiaStatus) {
      return invalid;
    }
    if (!options?.completion) {
      state.movingDestinations.add(id);
    }
    for (const entry of entries) {
      entry.moving = true;
      cancelRanges(entry.detail.id);
    }
    const move: MoveProgress = {
      committed: false,
      files: [],
      journalId: null,
      leftovers: [],
      running: [],
      staging: null,
    };
    const rollback = rollbackPoint(affected, id, options);
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await diskSpace();
    });
    cleanup.defer(() => {
      state.movingDestinations.delete(id);
    });
    cleanup.defer(async () => {
      for (const entry of entries) {
        entry.moving = false;
      }
      await Promise.all(
        move.running.filter((entry) => !entry.torrent).map((entry) => startTorrent(entry)),
      );
      changed("state");
    });
    cleanup.defer(async () => {
      if (move.staging && !move.journalId) {
        await rm(move.staging, { force: true, recursive: true });
      }
    });
    // Filesystem failures during the move are returned as a conflict after restoring the sources.
    const moved = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const staged = yield* stageMove(downloadPath, entries, move, options);
          if (staged instanceof ElysiaStatus) {
            return staged;
          }
          return yield* commitMove(destination, entries, waiting, move, options);
        }),
      ),
    );
    if (Result.isSuccess(moved)) {
      return moved.success;
    }
    if (!move.committed) {
      rollback();
      if (move.journalId) {
        const rolledBack = await finishMoveJournal(move.journalId);
        if (rolledBack instanceof ElysiaStatus) {
          return rolledBack;
        }
      }
    }
    return moveError(moved.failure);
  }

  async function updateOrganization(
    id: string,
    input: v.InferOutput<typeof torrentOrganizationSchema>,
  ) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const destination = state.destinations.get(input.categoryId ?? "default");
    if (!destination) {
      return problem(404, { detail: "Category not found" });
    }
    if (state.movingDestinations.size > 0) {
      return problem(409, {
        detail: "Wait for the current move to finish before changing organization",
      });
    }
    if (input.autoManaged && finalFolder(entry) !== resolvePath(destination.downloadPath)) {
      const moved = await reserveMove(destination, {
        entries: [entry],
        organization: input,
        updateDestination: false,
      });
      if (moved instanceof ElysiaStatus) {
        return moved;
      }
      return { ok: true };
    }
    const updated = await serial(entry, () => {
      Object.assign(entry.detail, input);
      if (input.autoManaged) {
        entry.detail.destinationId = destination.id;
      }
    });
    if (updated instanceof ElysiaStatus) {
      return updated;
    }
    return { ok: true };
  }

  /** Checks that the new name is free and resolves the directories the rename creates. */
  function renameTarget(entry: Entry, replacement: string, plannedDirectories: string[]) {
    const target = storagePath(entry.detail.savePath, replacement);
    if (target instanceof ElysiaStatus) {
      return target;
    }
    const observed = Effect.runSync(
      Effect.result(Effect.try({ catch: (error) => error, try: () => lstatSync(target) })),
    );
    if (Result.isSuccess(observed)) {
      return problem(409, {
        detail: "A file or folder already uses the requested name. It will not be overwritten",
      });
    }
    if (!missingPath(observed.failure)) {
      return problem(409, { detail: "Unable to inspect the new file or folder name" });
    }
    const directories: string[] = [];
    for (const directory of plannedDirectories) {
      const path = storagePath(entry.detail.savePath, directory);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      directories.push(path);
    }
    return directories;
  }

  async function rename(id: string, input: TorrentRenameInput) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    if (state.destinationOperation || state.networkOperation) {
      return problem(409, {
        detail: "Wait for the current move or network change before renaming files",
      });
    }
    const valid = validateMove([entry]);
    if (valid instanceof ElysiaStatus) {
      return valid;
    }
    const planned = renamedPaths(entry.detail.files, entry.filePaths, input);
    if (planned instanceof ElysiaStatus) {
      return planned;
    }
    if ([...planned.localPaths].every(([before, after]) => before === after)) {
      return { ok: true };
    }
    const directories = renameTarget(entry, planned.replacement, planned.directories);
    if (directories instanceof ElysiaStatus) {
      return directories;
    }
    const destination = state.destinations.get(entry.detail.destinationId);
    if (!destination) {
      return problem(404, { detail: "Tab not found" });
    }
    const moved = await reserveMove(
      { ...destination, downloadPath: entry.detail.savePath },
      {
        entries: [entry],
        rename: {
          ...planned,
          directories: directories.sort((a, b) => b.length - a.length),
          rollbackDirectories: planned.rollbackDirectories
            .map((directory) => join(entry.detail.savePath, directory))
            .sort((a, b) => b.length - a.length),
        },
        updateDestination: false,
      },
    );
    if (moved instanceof ElysiaStatus) {
      return moved;
    }
    return { ok: true };
  }

  async function moveCompleted(entry: Entry, downloadPath: string, completion: AbortSignal) {
    const destination = state.destinations.get(entry.detail.destinationId);
    if (!destination) {
      return problem(404, { detail: "Tab not found" });
    }
    return await reserveMove(
      { ...destination, downloadPath },
      { completion, entries: [entry], updateDestination: false },
    );
  }

  return {
    finishMoveJournal,
    moveCompleted,
    prepareDestination,
    prepareIncompleteFolder,
    removeDestination,
    rename,
    saveDestination,
    updateDestinationPresentation,
    updateOrganization,
  };
}

export type TorrentMoves = ReturnType<typeof torrentMoves>;
