import { existsSync, lstatSync } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";

import { eq, inArray } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import type * as v from "valibot";

import { operationReceipts, torrentDestinations } from "../../../../db/schema";
import { logOperation } from "../../../lib/logger.plugin";
import type {
  Destination,
  DestinationInput,
  DestinationPresentation,
} from "../../destinations/model";
import type { torrentOrganizationSchema, TorrentRenameInput } from "../model";
import type { EngineContext, Entry } from "./entries";
import { entryStatus } from "./entries";
import type { JournaledFile, Unsettled } from "./interrupted-files";
import { dropStagedCopy, interruptedFileReasons, settleMovedFile } from "./interrupted-files";
import type { TorrentPersistence } from "./persistence";
import { localName, torrentLabel } from "./projection";
import type { TorrentQueue } from "./queue";
import { pruneRenameDirectories, renamedPaths } from "./renames";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import { storageFailure, storageRoot } from "./storage";
import type { StorageInspection } from "./storage-inspection";
import type { StoragePaths } from "./storage-paths";
import {
  claimFiles,
  foreignFile,
  missingPath,
  recordedFile,
  recordedFiles,
  sharesFiles,
  storagePath,
  storedFile,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";
import type { FileStats } from "./types";

type RelocatedFile = Pick<JournaledFile, "source" | "staged" | "target">;

interface MoveJournal {
  committed: boolean;
  directories?: string[];
  files: JournaledFile[];
  rollbackDirectories?: string[];
  staging: string;
}

type OrganizationChange = Pick<v.InferOutput<typeof torrentOrganizationSchema>, "categoryId"> &
  Partial<v.InferOutput<typeof torrentOrganizationSchema>>;

interface MoveOptions {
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
  published: string[];
  rollback: (() => void) | null;
  running: Entry[];
  staging: string | null;
}

const moveMessages: Record<string, string> = {
  EACCES: "Permission denied while moving files",
  EEXIST: "A file already exists in the destination folder",
  ENOSPC: "Not enough space in the destination folder",
  EPERM: "Permission denied while moving files",
};

function moveError(cause: unknown) {
  const code = cause instanceof Error && "code" in cause ? String(cause.code) : "";
  const message = moveMessages[code] ?? "Unable to move files";
  return problem(409, { detail: `${message}. The original files are preserved.` });
}

/** Publishes staged copies on the same volume without overwriting any file. */
async function publishMove(files: RelocatedFile[], published: string[]) {
  const results = await Promise.allSettled(
    files.map(async (file) => {
      await mkdir(dirname(file.target), { recursive: true });
      await link(file.staged, file.target);
      published.push(file.target);
    }),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") {
    throw failure.reason;
  }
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
  const { libraryFiles, storageKey, storageReservations } = parts.paths;
  const { startAdmitted } = parts.queue;
  const { inspectStorage } = parts.storage;
  const { changed, diskSpace } = parts.telemetry;
  const { cancelRanges, serial, settleJournal, stop } = parts.transfers;

  async function prepareDestination(path: string) {
    const bound = [...state.entries.values()].filter(
      (entry) => entry.storageRoot && resolvePath(entry.detail.savePath) === resolvePath(path),
    );
    const identities = bound.map((entry) => entry.storageRoot);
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
          if (
            identities.length > 0 &&
            !identities.some(
              (identity) => identity?.dev === observed.dev && identity.ino === observed.ino,
            )
          ) {
            yield* Effect.tryPromise({
              catch: (cause) => cause,
              try: () => storageRoot(path, identities[0] ?? null),
            });
          }
        }),
      ),
    );
    if (Result.isFailure(root)) {
      return problem(409, {
        detail: storageFailure(root.failure, [], {
          dataDir: engineOptions.dataDir,
          expected: identities[0],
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

  /** Runs a move as the destination operation that other storage changes wait for. */
  async function reserveMove(destination: Destination, options?: MoveOptions) {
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
    const autoManaged = [...state.entries.values()].filter(
      (entry) => entry.detail.autoManaged && (entry.detail.categoryId ?? "default") === id,
    );
    if (
      id &&
      (input.moveFiles ||
        autoManaged.some((entry) => resolvePath(entry.detail.savePath) !== downloadPath))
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
    return { entry, file, source, sourceKey, target, targetKey };
  }

  /** Source and target ownership keys of each file that the move relocates. */
  function plannedFiles(
    entries: Entry[],
    downloadPath: string,
    renamed?: ReadonlyMap<string, string>,
  ) {
    const planned: (Extract<ReturnType<typeof plannedFile>, { file: FileStats }> & {
      recorded: StoredFileIdentity | undefined;
    })[] = [];
    for (const entry of entries) {
      const recorded = recordedFiles(entry);
      for (const file of entry.detail.files) {
        const item = plannedFile(entry, file, downloadPath, renamed);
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
  ) {
    const [existing, stored] = await Promise.all([storedFile(target), storedFile(source)]);
    if (existing) {
      return problem(409, {
        detail: `A file already exists in the destination folder : ${target}. It will not be overwritten.`,
      });
    }
    if (!stored) {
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
    if ((entry.validateRetained || !entry.storageClaimed) && !recordedFile(recorded, source)) {
      return problem(409, {
        detail: `This file is not the one that the torrent used : ${source}. Locate the torrent's files before moving them.`,
      });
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

  async function planMove(
    entries: Entry[],
    downloadPath: string,
    staging: string,
    renamed?: ReadonlyMap<string, string>,
  ) {
    const reserved = storageReservations(new Set(entries));
    if (reserved instanceof ElysiaStatus) {
      return reserved;
    }
    const planned = plannedFiles(entries, downloadPath, renamed);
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
    for (const entry of entries) {
      entry.otherClaim = {
        paths: entry.detail.files.map((file) => renamed?.get(file.path) ?? file.path),
        savePath: downloadPath,
      };
    }
    const files = await Promise.all(
      planned.map((item, index) => plannedCopy(item, join(staging, String(index)))),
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
    return resolved;
  }

  function refreshSharing(entries: Set<Entry>) {
    for (const entry of entries) {
      if (entry.readOnly) {
        entry.readOnly = sharesFiles(entry);
        save(entry);
      }
    }
  }

  /** Reconcile a persisted move using inode ownership before removing any old or published copy. */
  async function reconcileMove(id: string, unfinished: Map<Entry, Unsettled[]>) {
    const receipt = db.select().from(operationReceipts).where(eq(operationReceipts.id, id)).get();
    if (receipt?.status !== "pending") {
      return;
    }
    const journal = JSON.parse(receipt.result ?? "{}") as MoveJournal;
    if (!(journal.committed || existsSync(dirname(journal.staging)))) {
      return problem(409, {
        detail: "The destination folder is unavailable. Connect its drive, then restart Tofu.",
      });
    }
    const [current, stale] = journal.committed
      ? (["target", "source"] as const)
      : (["source", "target"] as const);
    const library = libraryFiles();
    const results = await Promise.allSettled(
      journal.files.map(async (file) => {
        const entry = library.get(file[current]);
        const other = library.get(file[stale]);
        if (!entry || (other && other !== entry)) {
          await dropStagedCopy(file[current], file.staged);
          return;
        }
        const [result] = await Promise.allSettled([settleMovedFile(journal.committed, file)]);
        const unsettled =
          result.status === "rejected"
            ? { paths: [file[stale]], reason: interruptedFileReasons.storage }
            : result.value;
        if (unsettled) {
          unfinished.set(entry, [...(unfinished.get(entry) ?? []), unsettled]);
        }
        if (result.status === "rejected") {
          throw result.reason;
        }
        return unsettled;
      }),
    );
    refreshSharing(
      new Set(journal.files.flatMap((file) => library.get(file[current]) ?? [])).difference(
        unfinished,
      ),
    );
    const failure = results.find((result) => result.status === "rejected");
    if (failure) {
      throw failure.reason;
    }
    const [refused] = [...unfinished.values()].flat();
    if (refused) {
      return problem(409, { detail: refused.reason });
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
    for (const receipt of receipts.filter(({ kind }) => kind === "move")) {
      const journal = JSON.parse(receipt.result ?? "{}") as MoveJournal;
      const current = journal.committed ? "target" : "source";
      const files = journal.files.filter((file) => library.get(file[current]) === entry);
      // biome-ignore lint/performance/noAwaitInLoops: Each interrupted operation is cleaned before the next one.
      const dropped = await Promise.allSettled(
        files.map((file) => dropStagedCopy(file[current], file.staged)),
      );
      const kept = files.filter((_file, index) => {
        const result = dropped[index];
        return !(result?.status === "fulfilled" && result.value);
      });
      if (kept.length > 0) {
        logOperation("warn", {
          component: "storage",
          context: { paths: kept.map((file) => file.staged), torrentId: entry.detail.id },
          dataDir: engineOptions.dataDir,
          operation: "keep-staged-copies",
        });
      }
      await Effect.runPromise(pruneRenameDirectories([journal.staging]));
    }
  }

  function finishMoveJournal(id: string) {
    return settleJournal(id, (unfinished) => reconcileMove(id, unfinished));
  }

  /** Captures what a failed move restores before its journal is committed. */
  function rollbackPoint(entries: Entry[], id: string) {
    const originals = new Map(
      entries.map((entry) => [
        entry,
        {
          files: entry.detail.files,
          filePaths: entry.filePaths,
          openedFiles: entry.openedFiles,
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
        Object.assign(entry.detail, original.organization);
        entry.storageRoot = original.root;
        entry.readOnly = original.readOnly;
        entry.storageFiles = original.storageFiles;
        entry.validateRetained = original.validateRetained;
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
    const invalid = validateMove(entries);
    if (invalid instanceof ElysiaStatus) {
      return invalid;
    }
    move.rollback = rollbackPoint(entries, id);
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
      try: () => prepareDestination(downloadPath),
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
      try: () => planMove(entries, downloadPath, staging, options?.rename?.localPaths),
    });
    if (planned instanceof ElysiaStatus) {
      return planned;
    }
    move.files = planned;
  });

  function relocateEntry(
    entry: Entry,
    downloadPath: string,
    movedRoot: StorageIdentity,
    options: MoveOptions | undefined,
    organizationUpdate: object | undefined,
  ) {
    const owned = entry.detail.files.map((file) => !foreignFile(entry, file));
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
    }
    entry.storageFiles = [];
    claimFiles(entry, (file) => owned[file.index] === true);
    entry.validateRetained = false;
  }

  /** Journals, copies and publishes the staged files, then commits the new paths together. */
  const commitMove = Effect.fnUntraced(function* (
    destination: Destination,
    entries: Entry[],
    move: MoveProgress,
    options?: MoveOptions,
  ) {
    const { id, downloadPath } = destination;
    const updateDestination = options?.updateDestination !== false;
    const updateDefault = id === "default" && updateDestination;
    const organizationUpdate = options?.organization
      ? { ...options.organization, destinationId: id }
      : undefined;
    const { files } = move;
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
              size: stats.size,
            };
          }),
        ),
    });
    const moveId = `move:${crypto.randomUUID()}`;
    const journal = {
      committed: false,
      directories: options?.rename?.directories ?? [],
      files: sourceIdentities,
      rollbackDirectories: options?.rename?.rollbackDirectories ?? [],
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
    const copies = yield* Effect.promise(() =>
      Promise.allSettled(
        files.map((file) =>
          options?.rename ? link(file.source, file.staged) : copyFile(file.source, file.staged),
        ),
      ),
    );
    const failure = copies.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") {
      return yield* Effect.fail(failure.reason);
    }
    yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => publishMove(files, move.published),
    });
    const movedRoot = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => storageRoot(downloadPath, null),
    });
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
    const entries = (options?.entries ?? [...state.entries.values()]).filter(
      (entry) =>
        (options !== undefined || entry.detail.destinationId === id) &&
        (options?.rename !== undefined || resolvePath(entry.detail.savePath) !== downloadPath),
    );
    const invalid = validateMove(entries);
    if (invalid instanceof ElysiaStatus) {
      return invalid;
    }
    state.movingDestinations.add(id);
    for (const entry of entries) {
      entry.moving = true;
      cancelRanges(entry.detail.id);
    }
    const move: MoveProgress = {
      committed: false,
      files: [],
      journalId: null,
      published: [],
      rollback: null,
      running: [],
      staging: null,
    };
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await diskSpace();
    });
    cleanup.defer(() => {
      state.movingDestinations.delete(id);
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
        await rm(move.staging, { force: true, recursive: true });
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
          return yield* commitMove(destination, entries, move, options);
        }),
      ),
    );
    if (Result.isSuccess(moved)) {
      return moved.success;
    }
    if (!move.committed) {
      move.rollback?.();
      if (move.journalId) {
        const rolledBack = await finishMoveJournal(move.journalId);
        if (rolledBack instanceof ElysiaStatus) {
          return rolledBack;
        }
      }
    }
    return moveError(moved.failure);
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
    const inFolder = () =>
      resolvePath(entry.detail.savePath) === resolvePath(destination.downloadPath);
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

  return {
    dropStagedCopies,
    finishMoveJournal,
    prepareDestination,
    removeDestination,
    rename,
    saveDestination,
    updateDestinationPresentation,
    updateOrganization,
  };
}

export type TorrentMoves = ReturnType<typeof torrentMoves>;
