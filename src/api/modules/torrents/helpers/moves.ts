import { createReadStream, createWriteStream, existsSync, lstatSync } from "node:fs";
import { mkdir, mkdtemp, statfs } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { pipeline } from "node:stream/promises";

import { and, eq, inArray } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import type * as v from "valibot";

import { operationReceipts, torrentDestinations } from "../../../../db/schema";
import { durableTransaction, settled } from "../../../lib/db";
import { logOperation } from "../../../lib/logger.plugin";
import type {
  Destination,
  DestinationInput,
  DestinationPresentation,
} from "../../destinations/model";
import type { torrentOrganizationSchema, TorrentRenameInput } from "../model";
import type { EngineContext, Entry } from "./entries";
import { exactLstat, fileIdentity, sameIdentity, sameNumber } from "./file-identity";
import type { JournaledFile, ObservedFile, SurvivingData, Unsettled } from "./interrupted-files";
import {
  copyChunkBytes,
  discardCopies,
  dropStagedCopy,
  fileDigest,
  fileErrorCode,
  hardLinkFailure,
  interruptedFileReasons,
  observedFile,
  originalRemains,
  publishFile,
  settleMovedFile,
  syncFolders,
  syncPath,
} from "./interrupted-files";
import type { TorrentPersistence } from "./persistence";
import { localName, torrentLabel } from "./projection";
import type { TorrentQueue } from "./queue";
import { pruneRenameDirectories, renamedPaths } from "./renames";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import { storageFailure, storageRoot } from "./storage";
import type { StorageInspection } from "./storage-inspection";
import type { StoragePaths, StorageReservations } from "./storage-paths";
import {
  changedSince,
  claimFiles,
  enginePartsFiles,
  enginePartsPath,
  entryPartsPath,
  foreignFile,
  hasOwnFolder,
  missingPath,
  movedRecord,
  movesPartsFile,
  ownPartsPath,
  parentDirectories,
  realFolder,
  recordedFile,
  recordedFiles,
  sharesFiles,
  storagePath,
  storedFile,
  unselectedRecords,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";
import type { FileStats } from "./types";

type RelocatedFile = Pick<JournaledFile, "source" | "staged" | "target">;

interface PlannedPartsFiles {
  files: RelocatedFile[];
  found: boolean;
  leftovers: string[];
}

interface MoveJournal {
  committed: boolean;
  directories?: string[];
  files: JournaledFile[];
  leftovers?: string[];
  rollbackDirectories?: string[];
  roots?: { identity: StorageIdentity; path: string }[];
  staging: string;
}

interface Reconciliation {
  away: Set<string>;
  destinationAway: boolean;
  failure?: PromiseRejectedResult;
  id: string;
  journal: MoveJournal;
  justCommitted: boolean;
  keptCopies: string[];
  library: Pick<ReturnType<StoragePaths["libraryFiles"]>, "get">;
  otherFolders: string[];
  postponed: boolean;
  unfinished: Map<Entry, Unsettled[]>;
  waiting: boolean;
}

interface CompletionMove {
  postpone: () => void;
  ready: () => Promise<ElysiaStatus<409, { detail: string }> | undefined>;
  signal: AbortSignal;
}

type OrganizationChange = Pick<v.InferOutput<typeof torrentOrganizationSchema>, "categoryId"> &
  Partial<v.InferOutput<typeof torrentOrganizationSchema>>;

interface MoveOptions {
  completion?: CompletionMove;
  entries: Entry[];
  organization?: OrganizationChange;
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
  leftovers: string[];
  rollback: (() => void) | null;
  running: Entry[];
  staging: string | null;
}

const moveMessages: Record<string, string> = {
  EACCES: "Permission denied while moving files",
  EDQUOT: "Not enough space in the destination folder",
  EEXIST: "A file already exists in the destination folder",
  EIO: "A drive failed to read or store the files correctly",
  ENOSPC: "Not enough space in the destination folder",
  EPERM: "Permission denied while moving files",
};

function moveError(cause: unknown, committed: boolean) {
  if (committed) {
    return problem(409, {
      detail:
        "The files were moved, but Tofu could not finish removing the old copies. It tries again by itself every minute.",
    });
  }
  const message = moveMessages[fileErrorCode(cause)] ?? "Unable to move files";
  return problem(409, { detail: `${message}. The original files are preserved.` });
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

async function linkStaged(
  file: JournaledFile & { nlink: number },
  targetDevice: number,
  options: MoveOptions | undefined,
) {
  return (
    (options?.rename !== undefined || (file.dev === targetDevice && file.nlink === 1)) &&
    (await hardLinkFailure(file.source, file.staged)) === null
  );
}

async function requireSpace(folder: string, bytes: number) {
  const disk = await statfs(folder);
  if (disk.bavail * disk.bsize < bytes) {
    throw Object.assign(new Error("The destination cannot hold every copied file"), {
      code: "ENOSPC",
    });
  }
}

function missingSource(file: FileStats, source: string) {
  const unselected = file.priority === "skip" && file.progress !== 1;
  const downloaded = (file.downloaded ?? 0) > 0 || (file.progress === 1 && file.length > 0);
  return downloaded && !unselected
    ? problem(404, {
        detail: `The downloaded file is no longer present : ${source}. Restore it or verify the torrent before retrying.`,
      })
    : null;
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

function folderAncestors(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [] : [parent, ...folderAncestors(parent)];
}

async function unavailableFolders({ roots, staging }: MoveJournal) {
  const folders = [...(roots ?? []), { identity: null, path: dirname(staging) }];
  const observed = await Promise.allSettled(
    folders.map((folder) => storageRoot(folder.path, folder.identity)),
  );
  return new Set(
    folders
      .filter((_folder, index) => observed[index]?.status === "rejected")
      .map(({ path }) => resolvePath(path)),
  );
}

function inFolders(folders: Iterable<string>, path: string) {
  return [...folders].some((folder) => path.startsWith(join(folder, sep)));
}

const folderSignature = (folders: Set<string>) => JSON.stringify([...folders].sort());

function matchesRecord(
  current: ObservedFile | null,
  recorded: Pick<StoredFileIdentity, "exactIno" | "ino" | "mtimeMs" | "size">,
) {
  return (
    current !== null &&
    sameNumber(current, recorded) &&
    current.size === recorded.size &&
    current.mtimeMs === recorded.mtimeMs
  );
}

async function verifiedFile({ detail, storageFiles }: Entry, index: number) {
  const file = detail.files[index];
  const recorded = storageFiles.find((stored) => stored.path === file?.path);
  if (file?.progress !== 1 || !recorded?.complete) {
    return null;
  }
  const path = join(detail.savePath, file.path);
  const observed = await observedFile(path);
  return observed && matchesRecord(observed, recorded) ? { observed, path } : null;
}

function unsettledData(entry: Entry) {
  const { detail, locating, moving, storageClaimed, validateRetained, verifying } = entry;
  const damaged = detail.storageIssue && detail.storageIssue.kind !== "storage-unavailable";
  return Boolean(damaged || locating || moving || verifying || validateRetained || !storageClaimed);
}

async function currentPartsFile(
  entry: Entry,
  { staged, target }: JournaledFile,
  signal: AbortSignal,
) {
  const path = await ownPartsPath(entry, realFolder(entry));
  const observed = path && (await observedFile(path));
  if (!observed) {
    return null;
  }
  const copies = [staged, target].filter((copy) => existsSync(copy));
  const [current, ...copied] = await Promise.all(
    [path, ...copies].map((copy) => fileDigest(copy, signal)),
  );
  return copied.every((digest) => digest === current) ? { observed, path } : null;
}

async function resumedData(
  entry: Entry,
  file: JournaledFile,
  signal: AbortSignal,
): Promise<SurvivingData | null> {
  if (file.resumedIndex === -1) {
    const current = await currentPartsFile(entry, file, signal);
    if (current) {
      return current;
    }
  }
  const verified = await verifiedFile(entry, file.resumedIndex ?? -1);
  if (verified) {
    return verified;
  }
  const observed = file.ino === 0 ? null : await observedFile(file.source);
  return observed && matchesRecord(observed, file) ? { observed, path: file.source } : null;
}

function checking({ torrent, verifying }: Entry) {
  return verifying !== undefined || (torrent !== null && !torrent.ready);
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
  const { claimed, libraryFiles, releaseJournal, reserveJournal, storageReservations } =
    parts.paths;
  const { reconcileQueue, startAdmitted } = parts.queue;
  const { inspectStorage } = parts.storage;
  const { changed, diskSpace } = parts.telemetry;
  const { cancelRanges, recordingProblem, serial, settleJournal, stop } = parts.transfers;
  const unavailableMoves = new Map<string, string>();

  function finalFolder(entry: Entry) {
    return resolvePath(entry.detail.finalPath ?? entry.detail.savePath);
  }

  async function prepareDestination(path: string) {
    const bound = [...state.entries.values()].flatMap((entry) => {
      const identity = entry.detail.finalPath === null ? entry.storageRoot : entry.finalRoot;
      return identity && finalFolder(entry) === resolvePath(path) ? [identity] : [];
    });
    // A bound folder must still be the volume its torrents were written to.
    const root = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          if (!bound.length) {
            yield* Effect.tryPromise({
              catch: (cause) => cause,
              try: () => mkdir(path, { recursive: true }),
            });
          }
          const observed = yield* Effect.tryPromise({
            catch: (cause) => cause,
            try: () => storageRoot(path, null),
          });
          if (bound.length > 0 && !bound.some((identity) => sameIdentity(identity, observed))) {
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
      seeding: input.seeding === undefined ? (previous?.seeding ?? null) : input.seeding,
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

  function destinationRemoval(id: string) {
    const removed =
      id === "default" ? [...state.destinations.keys()].find((key) => key !== "default") : id;
    const successor = removed === undefined ? undefined : state.destinations.get(removed);
    if (!(removed && successor)) {
      return problem(409, { detail: "At least one tab is required" });
    }
    return { changes: reassignedEntries(id, removed), removed, successor };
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
    const removal = destinationRemoval(id);
    if (removal instanceof ElysiaStatus) {
      return removal;
    }
    const { changes, removed, successor } = removal;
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
    const name = localName(entry.detail.files, entry.detail.name);
    if (!entry.metadata) {
      return problem(409, {
        detail: `The metadata for ${name} is not available yet.`,
      });
    }
    if (checking(entry)) {
      return problem(409, {
        detail: `${name} is being verified. Try again after verification completes.`,
      });
    }
    if (entry.detail.error) {
      return problem(409, {
        detail: `Unable to move ${name} : ${entry.detail.error}`,
      });
    }
  }

  function validateMove(entries: Entry[], options?: MoveOptions) {
    if (state.reuseTransition) {
      return problem(409, { detail: "Wait for shared data verification to finish" });
    }
    if (state.networkOperation) {
      return problem(409, { detail: "Wait for the network change to finish before moving files" });
    }
    for (const entry of entries) {
      const conflict = entryMoveConflict(entry);
      if (conflict) {
        if (checking(entry)) {
          options?.completion?.postpone();
        }
        return conflict;
      }
    }
  }

  /** The source and target of one file and their ownership keys. */
  function plannedFile(
    entry: Entry,
    file: FileStats,
    downloadPath: string,
    reserved: StorageReservations,
    renamed?: ReadonlyMap<string, string>,
  ) {
    const source = storagePath(entry.detail.savePath, file.path);
    if (source instanceof ElysiaStatus) {
      return source;
    }
    const sourceKey = reserved.key(entry.detail.savePath, file.path);
    if (sourceKey instanceof ElysiaStatus) {
      return sourceKey;
    }
    const nextPath = renamed?.get(file.path) ?? file.path;
    const target = storagePath(downloadPath, nextPath);
    if (target instanceof ElysiaStatus) {
      return target;
    }
    const targetKey = reserved.key(downloadPath, nextPath);
    if (targetKey instanceof ElysiaStatus) {
      return targetKey;
    }
    return { entry, file, source, sourceKey, target, targetKey };
  }

  /** Source and target ownership keys of each file that the move relocates. */
  function plannedFiles(
    entries: Entry[],
    downloadPath: string,
    reserved: StorageReservations,
    renamed?: ReadonlyMap<string, string>,
  ) {
    const planned: (Extract<ReturnType<typeof plannedFile>, { file: FileStats }> & {
      recorded: StoredFileIdentity | undefined;
    })[] = [];
    for (const entry of entries) {
      const recorded = recordedFiles(entry);
      for (const file of entry.detail.files) {
        const item = plannedFile(entry, file, downloadPath, reserved, renamed);
        if (item instanceof ElysiaStatus) {
          return item;
        }
        if (renamed && item.sourceKey === item.targetKey) {
          continue;
        }
        planned.push({ ...item, recorded: recorded.get(file.path) });
      }
    }
    return planned;
  }

  /** Checks that the source file exists intact and that the move will not overwrite a target. */
  async function plannedCopy(
    {
      entry,
      file,
      recorded,
      source,
      target,
    }: {
      entry: Entry;
      file: FileStats;
      recorded: StoredFileIdentity | undefined;
      source: string;
      target: string;
    },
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
      return inPartsFile ? null : missingSource(file, source);
    }
    if (!stored.isFile()) {
      return problem(409, { detail: `This path is not a file : ${source}` });
    }
    if ((entry.validateRetained || !entry.storageClaimed) && !recordedFile(recorded, source)) {
      return problem(409, {
        detail: `This file is not the one that the torrent used : ${source}. Locate the torrent's files before moving them.`,
      });
    }
    const unticked = inPartsFile && file.priority === "skip";
    if (!unticked && stored.size < (file.downloaded ?? 0)) {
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
    entry: Entry,
    downloadPath: string,
    staging: string,
    renaming: MoveOptions["rename"],
  ) {
    const { detail } = entry;
    const found = await enginePartsFiles(
      detail.savePath,
      detail.id,
      detail.files.map((file) => file.path),
    );
    const [first] = detail.files;
    if (!first || found.length === 0) {
      return { files: [], found: false, leftovers: [] };
    }
    const current = enginePartsPath(detail.savePath, detail.id, first.path);
    const source = found.includes(current) ? current : (found[0] ?? current);
    const target = enginePartsPath(
      downloadPath,
      detail.id,
      renaming?.localPaths.get(first.path) ?? first.path,
    );
    if (target !== source && existsSync(target)) {
      if (!movesPartsFile(entry, found)) {
        return { files: [], found: true, leftovers: found };
      }
      return problem(409, {
        detail: `A file already exists in the destination folder : ${target}. It will not be overwritten.`,
      });
    }
    return {
      files:
        target === source
          ? []
          : [{ source, staged: join(staging, `${detail.id}-${basename(source)}`), target }],
      found: true,
      leftovers: found.filter((path) => path !== source && path !== target),
    };
  }

  async function plannedParts(
    entries: Entry[],
    downloadPath: string,
    staging: string,
    renaming: MoveOptions["rename"],
  ) {
    const planned: PlannedPartsFiles[] = [];
    for (const entry of entries) {
      // biome-ignore lint/performance/noAwaitInLoops: Each torrent's parts file is checked before anything is copied.
      const partsFile = await plannedPartsFiles(entry, downloadPath, staging, renaming);
      if (partsFile instanceof ElysiaStatus) {
        return partsFile;
      }
      planned.push(partsFile);
    }
    return planned;
  }

  function claimTargets(
    entries: Entry[],
    savePath: string,
    renamed: ReadonlyMap<string, string> | undefined,
  ) {
    for (const entry of entries) {
      entry.otherClaim = {
        paths: entry.detail.files.map((file) => renamed?.get(file.path) ?? file.path),
        savePath,
      };
    }
  }

  function dropOtherClaims(entries: Entry[]) {
    for (const entry of entries) {
      entry.otherClaim = undefined;
    }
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
    const planned = plannedFiles(entries, downloadPath, reserved, renamed);
    if (planned instanceof ElysiaStatus) {
      return planned;
    }
    const conflict = conflictingFile(planned, reserved.has);
    if (conflict) {
      const owner = reserved.get(conflict.sourceKey) ?? reserved.get(conflict.targetKey);
      return problem(409, {
        detail: `The file ${conflict.file.path} is already used by another torrent${owner ? `: ${torrentLabel(owner.detail)}` : ""}. Choose another folder.`,
      });
    }
    claimTargets(entries, downloadPath, renamed);
    const partsFiles = await plannedParts(entries, downloadPath, staging, renaming);
    if (partsFiles instanceof ElysiaStatus) {
      return partsFiles;
    }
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

  function pendingJournal(id: string) {
    const receipt = db.select().from(operationReceipts).where(eq(operationReceipts.id, id)).get();
    return receipt?.status === "pending" && receipt.kind === "move"
      ? (JSON.parse(receipt.result ?? "{}") as MoveJournal)
      : null;
  }

  function journalOwners(journal: MoveJournal, library = libraryFiles()) {
    return journal.files.flatMap((file) => {
      const owner =
        file.resumedBy === undefined
          ? settledOwner(journal, library, file).entry
          : state.entries.get(file.resumedBy);
      return owner ? [{ entry: owner, file }] : [];
    });
  }

  function journalEntries(id: string) {
    const journal = pendingJournal(id);
    return new Set(journal ? journalOwners(journal).map(({ entry }) => entry) : []);
  }

  function reserveMoveFiles(id: string, journal = pendingJournal(id)) {
    const owned = journal ? journalOwners(journal) : [];
    reserveJournal(
      id,
      owned.flatMap(({ entry, file }) =>
        (file.resumedBy === undefined ? [file.source, file.target] : [file.target]).map((path) => ({
          id: entry.detail.id,
          path,
        })),
      ),
    );
  }

  function refreshSharing(entries: Set<Entry>) {
    for (const entry of entries) {
      if (entry.readOnly) {
        entry.readOnly = sharesFiles(entry);
        save(entry);
      }
    }
  }

  function warnKept(operation: string, id: string, paths: string[]) {
    if (paths.length > 0) {
      logOperation("warn", {
        component: "storage",
        context: { operationId: id, paths },
        dataDir: engineOptions.dataDir,
        operation,
      });
    }
  }

  async function usesOriginal(entry: Entry, file: JournaledFile) {
    const verified = entry.storageFiles.find(
      ({ complete, path }) => complete && resolvePath(entry.detail.savePath, path) === file.source,
    );
    const stored = verified && (await storedFile(file.source));
    return (
      (stored &&
        sameNumber(stored, verified) &&
        stored.size === verified.size &&
        stored.mtimeMs === verified.mtimeMs) ||
      (await originalRemains(file, state.shutdown.signal))
    );
  }

  async function discardResumed({ id, keptCopies }: Reconciliation, file: JournaledFile) {
    const entry = state.entries.get(file.resumedBy ?? "");
    if (!entry) {
      if (!(await dropStagedCopy(file.source, file.staged, claimed))) {
        warnKept("keep-staged-copies", id, [file.staged]);
      }
      return true;
    }
    if (unsettledData(entry)) {
      return false;
    }
    const kept = await resumedData(entry, file, state.shutdown.signal);
    if (kept) {
      return await discardCopies(file, kept, {
        claimed,
        keep: (path) => keptCopies.push(path),
        signal: state.shutdown.signal,
      });
    }
    if (file.resumedIndex !== -1) {
      return false;
    }
    keptCopies.push(...[file.staged, file.target].filter((path) => existsSync(path)));
    return true;
  }

  async function settleResumed(move: Reconciliation, file: JournaledFile) {
    const [discarded] = await Promise.allSettled([
      move.destinationAway ? false : discardResumed(move, file),
    ]);
    if (discarded.status === "rejected") {
      warnKept("keep-staged-copies", move.id, [file.staged]);
    }
    if (discarded.status === "rejected" || !discarded.value) {
      move.waiting = true;
      return file;
    }
  }

  async function settleReachable(move: Reconciliation, entry: Entry, file: JournaledFile) {
    const { committed } = move.journal;
    const originalAway = inFolders(move.otherFolders, file.source);
    const { published, ...interrupted } = file;
    const movedParts = committed && file.target === entryPartsPath(entry, entry.detail.savePath);
    const [result] = await Promise.allSettled([
      settleMovedFile(committed, move.justCommitted ? { ...interrupted, published } : interrupted, {
        claimed: (path) => !(movedParts && path === file.source) && claimed(path),
        keep: (path) => move.keptCopies.push(path),
        originalAway,
        signal: state.shutdown.signal,
      }),
    ]);
    const unsettled =
      result.status === "rejected"
        ? {
            paths: [committed ? file.source : file.target],
            reason: interruptedFileReasons.storage,
          }
        : result.value;
    if (unsettled) {
      leaveUnfinished(move, entry, unsettled);
    } else if (originalAway) {
      move.keptCopies.push(file.source);
    }
    if (result.status === "rejected") {
      move.failure ??= result;
    }
    return unsettled && file;
  }

  function leaveUnfinished({ unfinished }: Reconciliation, entry: Entry, unsettled: Unsettled) {
    unfinished.set(entry, [...(unfinished.get(entry) ?? []), unsettled]);
  }

  async function settleOwned(move: Reconciliation, entry: Entry, file: JournaledFile) {
    const { committed } = move.journal;
    const originalAway = !committed && inFolders(move.otherFolders, file.source);
    const targetAway = inFolders(move.away, file.target);
    if (!(originalAway || targetAway)) {
      return await settleReachable(move, entry, file);
    }
    move.waiting = true;
    if (committed || originalAway) {
      leaveUnfinished(move, entry, {
        paths: [...(originalAway ? [file.source] : []), ...(targetAway ? [file.target] : [])],
        reason: interruptedFileReasons.unavailable,
      });
      return file;
    }
    const [intact] = await Promise.allSettled([usesOriginal(entry, file)]);
    if (intact.status === "fulfilled" && intact.value) {
      const resumedIndex = entry.detail.files.findIndex(
        ({ path }) => resolvePath(entry.detail.savePath, path) === file.source,
      );
      return { ...file, resumedBy: entry.detail.id, resumedIndex };
    }
    move.postponed = true;
    return file;
  }

  function settledOwner(
    { committed }: MoveJournal,
    library: Reconciliation["library"],
    file: JournaledFile,
  ) {
    const current = committed ? file.target : file.source;
    return { current, entry: library.get(current) };
  }

  async function settleFile(move: Reconciliation, file: JournaledFile) {
    if (file.resumedBy !== undefined) {
      return await settleResumed(move, file);
    }
    const { current, entry } = settledOwner(move.journal, move.library, file);
    if (entry) {
      return await settleOwned(move, entry, file);
    }
    if (move.destinationAway) {
      move.waiting = true;
      return file;
    }
    const [dropped] = await Promise.allSettled([dropStagedCopy(current, file.staged, claimed)]);
    if (dropped.status === "rejected") {
      move.failure ??= dropped;
      return file;
    }
    if (!dropped.value) {
      warnKept("keep-staged-copies", move.id, [file.staged]);
    }
  }

  async function closeMove({ id, journal }: Reconciliation) {
    if (journal.committed) {
      warnKept("keep-parts-files", id, journal.leftovers ?? []);
    }
    await Effect.runPromise(
      pruneRenameDirectories([
        ...((journal.committed ? journal.directories : journal.rollbackDirectories) ?? []),
        journal.staging,
      ]),
    );
    db.update(operationReceipts)
      .set({ completedAt: Date.now(), status: journal.committed ? "done" : "failed" })
      .where(eq(operationReceipts.id, id))
      .run();
  }

  /** Reconcile a persisted move using inode ownership before removing any old or published copy. */
  async function reconcileMove(
    id: string,
    unfinished: Map<Entry, Unsettled[]>,
    justCommitted: boolean,
  ): Promise<ElysiaStatus<409, { detail: string }> | undefined> {
    const journal = pendingJournal(id);
    if (!journal) {
      unavailableMoves.delete(id);
      return;
    }
    const away = await unavailableFolders(journal);
    unavailableMoves.set(id, folderSignature(away));
    const destination = resolvePath(dirname(journal.staging));
    const owners = libraryFiles();
    const library = new Map(
      journal.files
        .flatMap(({ source, target }) => [source, target])
        .map((path) => [path, owners.get(path)]),
    );
    const move: Reconciliation = {
      away,
      destinationAway: away.has(destination),
      id,
      journal,
      justCommitted,
      keptCopies: [],
      library,
      otherFolders: [...away].filter((path) => path !== destination),
      postponed: false,
      unfinished,
      waiting: false,
    };
    const remaining = await Effect.runPromise(
      Effect.forEach(
        journal.files,
        (file) => Effect.tryPromise({ catch: (cause) => cause, try: () => settleFile(move, file) }),
        { concurrency: 2 },
      ),
    );
    const left = await unavailableFolders(journal);
    if (folderSignature(left) !== folderSignature(away) && !state.closed) {
      unfinished.clear();
      return await reconcileMove(id, unfinished, justCommitted);
    }
    warnKept("keep-copies", id, move.keptCopies);
    refreshSharing(
      new Set(
        journal.files.flatMap(
          (file) => library.get(journal.committed ? file.target : file.source) ?? [],
        ),
      ).difference(unfinished),
    );
    const files = remaining.filter((file) => file !== undefined);
    if (files.length > 0) {
      db.update(operationReceipts)
        .set({ result: JSON.stringify({ ...journal, files }) })
        .where(eq(operationReceipts.id, id))
        .run();
      reserveMoveFiles(id, { ...journal, files });
    }
    if (move.failure) {
      throw move.failure.reason;
    }
    if (!move.waiting && files.length > 0) {
      unavailableMoves.delete(id);
    }
    const [refused] = [...unfinished.values()].flat();
    if (refused) {
      return problem(409, { detail: refused.reason });
    }
    if (move.postponed) {
      return problem(409, {
        detail:
          "The destination folder of an interrupted move is unavailable. Connect its drive, and Tofu undoes that move by itself.",
      });
    }
    if (files.length === 0) {
      await closeMove(move);
      unavailableMoves.delete(id);
    }
  }

  async function dropStagedCopies(entry: Entry) {
    if (!entry.hold) {
      return;
    }
    const receipts = db
      .select()
      .from(operationReceipts)
      .where(inArray(operationReceipts.id, entry.hold.operationIds))
      .all();
    const library = libraryFiles();
    const moves = receipts
      .filter(({ kind }) => kind === "move")
      .map((receipt) => {
        const journal = JSON.parse(receipt.result ?? "{}") as MoveJournal;
        const current = journal.committed ? ("target" as const) : ("source" as const);
        const files = journal.files.filter((file) => library.get(file[current]) === entry);
        return { current, files, journal, receipt };
      });
    for (const { current, files, journal, receipt } of moves) {
      // biome-ignore lint/performance/noAwaitInLoops: Each interrupted operation is cleaned before the next one.
      const dropped = await Promise.allSettled(
        files.map((file) => dropStagedCopy(file[current], file.staged, claimed)),
      );
      const kept = files.filter((_file, index) => {
        const result = dropped[index];
        return !(result?.status === "fulfilled" && result.value);
      });
      warnKept(
        "keep-staged-copies",
        receipt.id,
        kept.map((file) => file.staged),
      );
      await Effect.runPromise(pruneRenameDirectories([journal.staging]));
    }
  }

  async function finishMoveJournal(id: string, { justCommitted } = { justCommitted: false }) {
    if ([...journalEntries(id)].some((entry) => entry.locating)) {
      return problem(409, {
        detail: "Wait for the verification to finish before finishing the interrupted move",
      });
    }
    const refused = await settleJournal(id, (unfinished) =>
      reconcileMove(id, unfinished, justCommitted),
    );
    if (!pendingJournal(id)) {
      releaseJournal(id);
    }
    return refused;
  }

  async function retryUnavailableMoves() {
    for (const [id, lastAway] of [...unavailableMoves]) {
      const journal = pendingJournal(id);
      if (!journal || state.closed) {
        unavailableMoves.delete(id);
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Each interrupted move is reconciled on its own, so one unavailable drive does not block the others.
      const away = await unavailableFolders(journal);
      const reachable = away.size === 0 || folderSignature(away) !== lastAway;
      const [finished] = await Promise.allSettled([reachable && finishMoveJournal(id)]);
      if (finished.status === "rejected") {
        logOperation("error", {
          component: "storage",
          context: { operationId: id },
          dataDir: engineOptions.dataDir,
          error: finished.reason,
          operation: "settle-journal",
        });
      } else if (finished.value === undefined) {
        await reconcileQueue();
      }
    }
  }

  function interruptedEntries(id: string, library = libraryFiles()) {
    const files = pendingJournal(id)?.files.filter((file) => file.resumedBy === undefined) ?? [];
    return files.flatMap((file) =>
      [file.source, file.target].flatMap((path) => library.get(path) ?? []),
    );
  }

  async function settlePendingMoves(entries: Entry[]) {
    if (entries.some((entry) => entry.moving)) {
      return problem(409, {
        detail: "Tofu is finishing an interrupted move of these files. Try again afterward.",
      });
    }
    const library = libraryFiles();
    const pending = db
      .select({ id: operationReceipts.id })
      .from(operationReceipts)
      .where(and(eq(operationReceipts.kind, "move"), eq(operationReceipts.status, "pending")))
      .all()
      .filter(({ id }) => interruptedEntries(id, library).some((entry) => entries.includes(entry)));
    for (const { id } of pending) {
      // biome-ignore lint/performance/noAwaitInLoops: Each interrupted move finishes before the next one.
      const refused = await finishMoveJournal(id);
      if (refused && interruptedEntries(id).some((entry) => entries.includes(entry))) {
        return refused;
      }
    }
  }

  /** Captures what a failed move restores before its journal is committed. */
  function rollbackPoint(entries: Entry[], id: string, options?: MoveOptions) {
    const originals = new Map(
      entries.map((entry) => [
        entry,
        {
          files: entry.detail.files,
          filePaths: entry.filePaths,
          openedFiles: entry.openedFiles,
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
          validateRetained: entry.validateRetained,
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
        entry.openedFiles = original.openedFiles;
        entry.detail.finalPath = original.finalPath;
        entry.detail.moveError = original.moveError;
        entry.finalRoot = original.finalRoot;
        if (options?.organization) {
          Object.assign(entry.detail, original.organization);
        }
        entry.storageRoot = original.root;
        entry.readOnly = original.readOnly;
        entry.storageFiles = original.storageFiles;
        entry.validateRetained = original.validateRetained;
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
    { downloadPath, id }: Destination,
    entries: Entry[],
    move: MoveProgress,
    options?: MoveOptions,
  ) {
    yield* Effect.promise(() => Promise.allSettled(entries.map((entry) => entry.operation)));
    move.running = entries.filter(
      (entry) => !entry.paused && state.entries.get(entry.detail.id) === entry,
    );
    const invalid = validateMove(entries, options);
    if (invalid instanceof ElysiaStatus) {
      return invalid;
    }
    move.rollback = rollbackPoint(entries, id, options);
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
          const refused = await options.completion.ready();
          if (!refused) {
            await mkdir(downloadPath, { recursive: true });
          }
          return refused;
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
    const records = recordedFiles(entry);
    const owned = entry.detail.files.map((file) => !foreignFile(entry, file, records));
    const unselected = unselectedRecords(entry).map(({ file, record }) => ({
      file,
      record,
      unchanged: !changedSince(entry, record),
    }));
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
    entry.storageFiles = unselected.map(({ file, record, unchanged }) => {
      const moved = { ...record, path: renamed?.localPaths.get(file.path) ?? file.path };
      return unchanged ? movedRecord(entry, moved) : moved;
    });
    claimFiles(entry, (file) => owned[file.index] === true);
    entry.validateRetained = false;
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
            const stats = await exactLstat(file.source);
            return {
              ...file,
              ...fileIdentity(stats),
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
              hasOwnFolder(entry.detail),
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
    reserveMoveFiles(moveId);
    yield* Effect.tryPromise({ catch: (cause) => cause, try: () => settled(db) });
    const linked = yield* Effect.forEach(
      sourceIdentities,
      (file) =>
        Effect.tryPromise({
          catch: (cause) => cause,
          try: () => linkStaged(file, movedRoot.dev, options),
        }),
      { concurrency: 4 },
    );
    const copiedBytes = sourceIdentities.reduce(
      (sum, file, index) => (linked[index] ? sum : sum + file.size),
      0,
    );
    yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => requireSpace(move.staging ?? downloadPath, copiedBytes),
    });
    const copies = yield* Effect.forEach(
      sourceIdentities,
      (file: JournaledFile, index) =>
        Effect.result(
          Effect.tryPromise({
            catch: (cause) => cause,
            try: async (): Promise<JournaledFile> =>
              linked[index]
                ? file
                : {
                    ...file,
                    sha256: await copyVerified(
                      file.source,
                      file.staged,
                      options?.completion?.signal,
                    ),
                  },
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
      try: async () => {
        await settled(db);
        return await publishMove(journal.files);
      },
    });
    yield* Effect.promise(() =>
      syncFolders([
        ...parentDirectories(
          downloadPath,
          files.map((file) => file.target),
          true,
        ),
        ...folderAncestors(downloadPath),
      ]),
    );
    // Commit the journal, paths and organization together before removing any source.
    yield* Effect.try({
      catch: (cause) => cause,
      try: () => {
        const retargeted = waiting.filter(
          (entry) =>
            state.entries.get(entry.detail.id) === entry && entry.detail.finalPath !== null,
        );
        const restoreMoved = move.rollback;
        const restoreRetargeted = rollbackPoint(retargeted, id, options);
        move.rollback = () => {
          restoreRetargeted();
          restoreMoved?.();
        };
        durableTransaction(db, (tx) => {
          tx.update(operationReceipts)
            .set({ result: JSON.stringify({ ...journal, committed: true }) })
            .where(eq(operationReceipts.id, moveId))
            .run();
          for (const entry of entries) {
            relocateEntry(entry, downloadPath, movedRoot, options, organizationUpdate);
            save(entry, tx);
          }
          for (const entry of retargeted) {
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
        });
      },
    });
    move.committed = true;
    dropOtherClaims(entries);
    changed("state");
    const reconciled = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => finishMoveJournal(moveId, { justCommitted: true }),
    });
    if (reconciled instanceof ElysiaStatus) {
      return reconciled;
    }
  });

  async function affectedEntries({ downloadPath, id }: Destination, options?: MoveOptions) {
    const relocated = options?.rename !== undefined || options?.completion !== undefined;
    const candidates = (options?.entries ?? [...state.entries.values()]).filter(
      (entry) =>
        (options !== undefined || entry.detail.destinationId === id) &&
        (relocated || finalFolder(entry) !== downloadPath),
    );
    const unrecorded = options?.completion ? undefined : await recordingProblem(candidates);
    if (unrecorded) {
      return unrecorded;
    }
    const present = candidates.filter((entry) => state.entries.get(entry.detail.id) === entry);
    if (options?.updateDestination === false && present.length < candidates.length) {
      return problem(404, { detail: "Torrent not found" });
    }
    const entries = present.filter((entry) => relocated || entry.detail.finalPath === null);
    return { entries, waiting: present.filter((entry) => !entries.includes(entry)) };
  }

  async function moveDestination(destination: Destination, options?: MoveOptions) {
    const { id } = destination;
    await using cleanup = new AsyncDisposableStack();
    if (!options?.completion) {
      state.movingDestinations.add(id);
      cleanup.defer(() => {
        state.movingDestinations.delete(id);
      });
    }
    const affected = await affectedEntries(destination, options);
    if (affected instanceof ElysiaStatus) {
      return affected;
    }
    const { entries, waiting } = affected;
    const invalid = (await settlePendingMoves(entries)) ?? validateMove(entries, options);
    if (invalid) {
      return invalid;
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
      rollback: null,
      running: [],
      staging: null,
    };
    cleanup.defer(async () => {
      await diskSpace();
    });
    cleanup.defer(async () => {
      for (const entry of entries) {
        entry.otherClaim = undefined;
        entry.moving = false;
      }
      await Promise.all(
        move.running.filter((entry) => !entry.torrent).map((entry) => startAdmitted(entry)),
      );
      changed("state");
    });
    cleanup.defer(async () => {
      if (move.staging && !move.journalId) {
        await Effect.runPromise(pruneRenameDirectories([move.staging]));
      }
    });
    // Filesystem failures during the move are returned as a conflict after restoring the sources.
    const moved = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const staged = yield* stageMove(destination, entries, move, options);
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
      move.rollback?.();
      if (move.journalId) {
        dropOtherClaims(entries);
        const rolledBack = await finishMoveJournal(move.journalId);
        if (rolledBack instanceof ElysiaStatus) {
          return rolledBack;
        }
      }
    }
    return moveError(moved.failure, move.committed);
  }

  async function updateOrganization(id: string, input: OrganizationChange) {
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
    const inFolder = () => finalFolder(entry) === resolvePath(destination.downloadPath);
    if ((input.autoManaged ?? entry.detail.autoManaged) && !inFolder()) {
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
      if (entry.detail.autoManaged && inFolder()) {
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

  async function moveCompleted(entry: Entry, downloadPath: string, completion: CompletionMove) {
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
    dropStagedCopies,
    finishMoveJournal,
    interruptedEntries,
    journalEntries,
    reserveMoveFiles,
    retryUnavailableMoves,
    moveCompleted,
    prepareDestination,
    prepareIncompleteFolder,
    destinationRemoval,
    removeDestination,
    rename,
    saveDestination,
    updateDestinationPresentation,
    updateOrganization,
  };
}

export type TorrentMoves = ReturnType<typeof torrentMoves>;
