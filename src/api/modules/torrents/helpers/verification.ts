import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
} from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { pipeline } from "node:stream/promises";

import { eq } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { operationReceipts } from "../../../../db/schema";
import { durableTransaction, settled } from "../../../lib/db";
import { logOperation } from "../../../lib/logger.plugin";
import type { DetachJournal } from "../model";
import type { EngineContext, Entry } from "./entries";
import { buildDetail, entryStatus } from "./entries";
import { exactStats, fileIdentity, sameIdentity, sameNumber } from "./file-identity";
import type { ProvenFile, Unsettled } from "./interrupted-files";
import {
  copyChunkBytes,
  deleteProvenFile,
  fileDigest,
  interruptedFileReasons,
  observedFile,
  syncFolders,
  syncPath,
} from "./interrupted-files";
import { hasPadding, parseMetainfo } from "./metainfo";
import type { TorrentPersistence } from "./persistence";
import { torrentLabel } from "./projection";
import type { TorrentQueue } from "./queue";
import { pruneRenameDirectories } from "./renames";
import { inspectReuseFile } from "./reuse";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import { damagedIssue, storageFailure, storageRoot } from "./storage";
import type { StorageInspection } from "./storage-inspection";
import type { StoragePaths } from "./storage-paths";
import {
  bytesSharedWithLost,
  claimFiles,
  enginePartsFiles,
  foreignData,
  missingPath,
  parentDirectories,
  recordedFiles,
  reopenRecords,
  sharesFiles,
  storagePath,
  storedFile,
  unselectedOnDisk,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";

const recordingTurnKept = 5000;

const uncheckedMessage = (name: string) =>
  `Tofu cannot check this torrent yet: ${name} is not selected and is absent, and other files have a second hard link. Put that file back, or select it and try again: Tofu then downloads it and gives this torrent its own copy of the files.`;

const repairableIssues = new Set(["missing-files", "modified-files"]);

/** Hash verification, repair through a private copy of shared data, and relocation. */
export function torrentVerification(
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
  const { db, options: engineOptions, state } = ctx;
  const { get, save } = parts.persistence;
  const { claimed, releaseJournal, reserveJournal, storageReservations } = parts.paths;
  const { reconcileQueue } = parts.queue;
  const { inspectStorage, verifyData } = parts.storage;
  const { changed, subscribeChanges } = parts.telemetry;
  const { blockStorage, cancelRanges, heldProblem, recordingProblem, serial, settleJournal, stop } =
    parts.transfers;

  function assertVerification(entry: Entry) {
    if (entry.verifying || entryStatus(entry) === "checking") {
      return problem(409, { detail: "Verification is already in progress for this torrent" });
    }
    if (!entry.metadata) {
      return problem(409, { detail: "Metadata must be available before verification" });
    }
  }

  const awaitingVerification = new Set<Entry>();
  let verifyingAwaited = false;
  let lastCheckOrder = 0;

  function checksBlocked(entry: Entry) {
    return (
      state.reuseTransition !== null ||
      state.networkOperation !== null ||
      state.networkError !== null ||
      entry.moving === true ||
      entry.hold !== undefined
    );
  }

  function recordsSlowly({ recording, recordingAt }: Entry) {
    return recording !== undefined && Date.now() - (recordingAt ?? 0) > recordingTurnKept;
  }

  function addAwaiting(entry: Entry) {
    awaitingVerification.add(entry);
    entry.awaitingVerification = true;
    lastCheckOrder += 1;
    entry.checkOrder = lastCheckOrder;
    state.dirtyEntries.add(entry);
  }

  function startAwaiting(entry: Entry) {
    addAwaiting(entry);
    changed("state");
  }

  function stopAwaiting(entry: Entry) {
    awaitingVerification.delete(entry);
    entry.awaitingVerification = false;
  }

  function endCheck(entry: Entry) {
    if (entry.checkOrder !== undefined && state.entries.get(entry.detail.id) === entry) {
      state.dirtyEntries.add(entry);
    }
    entry.checkOrder = undefined;
  }

  function resumeUnfinishedChecks() {
    const unfinished = [...state.entries.values()]
      .filter(
        ({ checkOrder, detail, imported }) =>
          checkOrder !== undefined ||
          (imported?.checked === false && !detail.storageIssue && !detail.verificationError),
      )
      .sort(
        (one, other) =>
          (one.checkOrder ?? Number.MAX_SAFE_INTEGER) -
          (other.checkOrder ?? Number.MAX_SAFE_INTEGER),
      );
    for (const entry of unfinished) {
      addAwaiting(entry);
    }
    if (unfinished.length > 0) {
      changed("state");
    }
  }

  async function runChecked<Result>(entry: Entry, action: () => Promise<Result>) {
    const operation = serial(entry, action);
    entry.verifying = new AbortController();
    stopAwaiting(entry);
    cancelRanges(entry.detail.id);
    changed("state");
    using verification = new DisposableStack();
    verification.defer(() => {
      if (!state.closed) {
        endCheck(entry);
      }
      entry.verifying = undefined;
      entry.requested = !entry.torrent;
      entry.moveRetry = undefined;
      changed("state");
    });
    return await operation;
  }

  async function checkedOperation<Result>(entry: Entry, action: () => Promise<Result>) {
    const denied = (await recordingProblem([entry])) ?? assertVerification(entry);
    if (denied instanceof ElysiaStatus) {
      return denied;
    }
    const result = await runChecked(entry, action);
    const reconciled = await reconcileQueue(entry.detail.id);
    if (result instanceof ElysiaStatus) {
      return result;
    }
    if (reconciled instanceof ElysiaStatus) {
      return reconciled;
    }
    return { ok: true };
  }

  function unfinishedSelection({ detail }: Entry) {
    return detail.files.filter((file) => file.priority !== "skip" && file.progress !== 1);
  }

  /** Whether every selected file verified completely. */
  function verifiedSelection(entry: Entry) {
    return unfinishedSelection(entry).length === 0;
  }

  function provenBytes(entry: Entry) {
    const { files, storageIssue } = buildDetail(entry);
    return (storageIssue && entry.provenBytes) || files.map((file) => file.downloaded);
  }

  async function withoutLostPieces(entry: Entry, proven: (number | null)[]) {
    if (!entry.metadata) {
      return proven;
    }
    const parsed = await parseMetainfo(Buffer.from(entry.metadata, "base64"));
    const present = await unselectedOnDisk(entry);
    const kept = new Set(present.flatMap((item) => (item.kept ? [item.file.path] : [])));
    const shared = bytesSharedWithLost(entry, parsed, kept);
    return proven.map((bytes, index) => bytes && Math.max(0, bytes - (shared[index] ?? 0)));
  }

  async function keptSelection(entry: Entry, proven: (number | null)[]) {
    for (const file of unfinishedSelection(entry)) {
      const before = proven[file.index] ?? null;
      const verified = file.downloaded ?? 0;
      if (before === null || verified < before) {
        return false;
      }
      if (before === 0) {
        const path = storagePath(entry.detail.savePath, file.path);
        // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
        if (verified > 0 || path instanceof ElysiaStatus || (await storedFile(path))?.size) {
          return false;
        }
      }
    }
    return true;
  }

  function reportVerification(entry: Entry, failure: unknown) {
    if (state.entries.get(entry.detail.id) !== entry || checksBlocked(entry)) {
      return;
    }
    logOperation("error", {
      component: "torrent-verification",
      context: { torrentId: entry.detail.id },
      dataDir: engineOptions.dataDir,
      error: failure,
      operation: "verify",
    });
    entry.detail.verificationError =
      failure instanceof ElysiaStatus
        ? failure.response.detail
        : "Verification stopped on an unexpected error";
    state.dirtyEntries.add(entry);
    changed("state");
  }

  async function provableRecords(entry: Entry) {
    const { files, id, savePath } = entry.detail;
    const paths = files.map(({ path }) => path);
    const partsFiles = await enginePartsFiles(savePath, id, paths);
    return partsFiles.length > 0 ? [] : await unselectedOnDisk(entry);
  }

  function checkedRecords(
    entry: Entry,
    recorded: StoredFileIdentity[],
    unselected: Awaited<ReturnType<typeof provableRecords>>,
  ) {
    const records = recordedFiles(entry);
    const finished = new Map(
      entry.detail.files
        .filter(({ progress }) => progress === 1)
        .map((file) => [file.path, file] as const),
    );
    for (const file of recorded) {
      if (!records.has(file.path) || (file.complete && !finished.has(file.path))) {
        records.set(file.path, file);
      }
    }
    for (const { current, file, found } of unselected) {
      const known = { found, recorded: records.get(file.path) };
      if (finished.has(file.path) && !foreignData(entry, file, known)) {
        records.set(file.path, current);
      }
    }
    return [...records.values()];
  }

  async function verifyFiles(entry: Entry) {
    const { verificationError } = entry.detail;
    entry.detail.verificationError = null;
    const before = provenBytes(entry);
    const proven = await withoutLostPieces(entry, before);
    await inspectStorage(entry);
    const recorded = entry.storageFiles;
    const unselected = await provableRecords(entry);
    const verified = await verifyData(entry);
    if (verified instanceof ElysiaStatus) {
      if (entry.verifying?.signal.aborted) {
        entry.detail.verificationError = verificationError;
      } else {
        reportVerification(entry, verified);
      }
      return verified;
    }
    entry.storageFiles = checkedRecords(entry, recorded, unselected);
    const invalid = entry.detail.files.filter(
      (file) => file.priority !== "skip" && (file.downloaded ?? 0) < (proven[file.index] ?? 0),
    );
    if (invalid.length) {
      entry.provenBytes = before;
    }
    if (invalid.length && !entry.detail.storageIssue) {
      entry.detail.storageIssue = damagedIssue(entry.detail, invalid);
      entry.detail.error = entry.detail.storageIssue.message;
    }
    if (await keptSelection(entry, proven)) {
      entry.detail.storageIssue = null;
      entry.detail.error = null;
    }
    if (!entry.detail.storageIssue) {
      reopenRecords(entry, ({ progress }) => progress !== 1);
    }
    if (entry.imported && !entry.detail.storageIssue) {
      if (!verifiedSelection(entry)) {
        entry.completion = "pending";
      }
      entry.imported = entry.imported.running ? { checked: true, running: true } : undefined;
    }
    const unfinished = unfinishedSelection(entry);
    if (entry.readOnly && !entry.detail.storageIssue && unfinished.length) {
      entry.detail.storageIssue = damagedIssue(entry.detail, unfinished);
      entry.detail.error = entry.detail.storageIssue.message;
    }
  }

  function verify(id: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    return checkedOperation(entry, () => verifyFiles(entry));
  }

  async function verifyAwaitingEntry(entry: Entry) {
    if (state.entries.get(entry.detail.id) !== entry || assertVerification(entry)) {
      stopAwaiting(entry);
      endCheck(entry);
      changed("state");
      return;
    }
    const verified = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: () => runChecked(entry, () => verifyFiles(entry)),
        }),
      ),
    );
    const failure = Result.isFailure(verified) ? verified.failure : verified.success;
    if (failure === undefined) {
      return;
    }
    if (!(failure instanceof ElysiaStatus)) {
      reportVerification(entry, failure);
    } else if (checksBlocked(entry)) {
      startAwaiting(entry);
    }
  }

  async function verifyAwaiting() {
    if (verifyingAwaited) {
      return;
    }
    verifyingAwaited = true;
    while (!state.closed) {
      const entry = awaitingVerification
        .values()
        .find(
          (item) =>
            !(checksBlocked(item) || recordsSlowly(item)) && entryStatus(item) !== "checking",
        );
      if (!entry) {
        break;
      }
      if (entry.recording) {
        // biome-ignore lint/performance/noAwaitInLoops: Hashing one torrent at a time keeps the drive reading one file in order.
        await Promise.race([entry.recording, state.closing.promise, Bun.sleep(1000)]);
        continue;
      }
      await verifyAwaitingEntry(entry);
    }
    verifyingAwaited = false;
  }

  function queueVerification(id: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const denied = assertVerification(entry);
    if (denied) {
      return denied;
    }
    if (entry.hold) {
      return heldProblem();
    }
    if (awaitingVerification.has(entry)) {
      return problem(409, { detail: "Verification is already waiting for this torrent" });
    }
    startAwaiting(entry);
    return { ok: true };
  }

  function verifyAdopted(id: string) {
    const entry = get(id);
    if (!(entry instanceof ElysiaStatus)) {
      startAwaiting(entry);
    }
  }

  subscribeChanges(() => {
    void verifyAwaiting();
  });

  async function detachedCopy(
    root: string,
    path: string,
    expected: Partial<DetachJournal["files"][number]["source"]>,
  ) {
    const observed = await Effect.runPromise(Effect.result(inspectReuseFile(root, path)));
    if (Result.isFailure(observed)) {
      const missing = missingPath(observed.failure);
      if (!missing && "code" in observed.failure) {
        throw observed.failure;
      }
      return { kept: null, missing };
    }
    const file = { path: join(root, path) };
    const current = await observedFile(file.path);
    const { mtimeMs, size } = { ...observed.success, ...expected };
    const recorded =
      expected.ino === undefined ? observed.success : { ...expected, ino: expected.ino };
    const kept =
      current !== null &&
      sameNumber(current, recorded) &&
      current.mtimeMs === mtimeMs &&
      current.size === size;
    return { kept: kept ? { ...file, observed: current } : null, missing: current === null };
  }

  async function removeSharedLink(
    { previousRoot, previousRootIdentity, root }: DetachJournal,
    { copy, path, source }: DetachJournal["files"][number],
  ): Promise<Unsettled | undefined> {
    const sharedRoot = previousRootIdentity.canonicalPath ?? previousRoot;
    const shared = await detachedCopy(sharedRoot, path, source);
    if (shared.missing) {
      return;
    }
    const paths = [join(previousRoot, path)];
    const { signal } = state.shutdown;
    if (!shared.kept) {
      return { paths, reason: interruptedFileReasons.changedOriginal };
    }
    const separated = await detachedCopy(root, path, { ...copy, size: source.size });
    if (
      !separated.kept ||
      (await fileDigest(shared.kept.path, signal)) !==
        (await fileDigest(separated.kept.path, signal))
    ) {
      return { paths, reason: interruptedFileReasons.unverified };
    }
    const outcome = await deleteProvenFile(shared.kept, separated.kept, claimed);
    if (outcome === "replaced" || outcome === "unproven") {
      const { changedOriginal, unverified } = interruptedFileReasons;
      return { paths, reason: outcome === "replaced" ? changedOriginal : unverified };
    }
  }

  async function sameContent(root: string, path: string, original: ProvenFile) {
    const { kept } = await detachedCopy(root, path, { size: original.observed.size });
    const { signal } = state.shutdown;
    return kept &&
      (await fileDigest(kept.path, signal)) === (await fileDigest(original.path, signal))
      ? kept
      : null;
  }

  async function removePrivateCopy(
    { previousRoot, previousRootIdentity, root }: DetachJournal,
    { copy, path, source }: DetachJournal["files"][number],
  ): Promise<Unsettled | undefined> {
    const [shared, separated] = await Promise.all([
      detachedCopy(previousRootIdentity.canonicalPath ?? previousRoot, path, source),
      detachedCopy(root, path, { ...copy }),
    ]);
    const separatedPath = join(root, path);
    if (shared.missing) {
      const kept = separated.missing ? [] : [separatedPath];
      return {
        paths: [join(previousRoot, path), ...kept],
        reason: interruptedFileReasons.lostOriginal,
      };
    }
    if (separated.missing) {
      return;
    }
    const copied = separated.kept ?? (shared.kept && (await sameContent(root, path, shared.kept)));
    if (!copied) {
      return { paths: [separatedPath], reason: interruptedFileReasons.replacedCopy };
    }
    if (!shared.kept) {
      return { paths: [separatedPath], reason: interruptedFileReasons.missingOriginal };
    }
    const outcome = await deleteProvenFile(copied, shared.kept, claimed);
    if (outcome === "replaced" || outcome === "unproven") {
      const { missingOriginal, replacedCopy } = interruptedFileReasons;
      return {
        paths: [separatedPath],
        reason: outcome === "replaced" ? replacedCopy : missingOriginal,
      };
    }
  }

  async function removeDetachedFiles(journal: DetachJournal, root: string) {
    const { committed } = journal;
    const identity = committed ? journal.previousRootIdentity : journal.rootIdentity;
    const observed = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({ catch: (cause) => cause, try: () => storageRoot(root, identity) }),
      ),
    );
    if (Result.isFailure(observed)) {
      if (!committed && missingPath(observed.failure) && existsSync(journal.previousRoot)) {
        return;
      }
      return { paths: [root], reason: interruptedFileReasons.unavailable };
    }
    for (const file of journal.files.filter(
      ({ copy, path }) => (committed || copy) && !claimed(join(root, path)),
    )) {
      // biome-ignore lint/performance/noAwaitInLoops: Check ownership before unlinking each old link or provisional copy.
      const unsettled = await (committed ? removeSharedLink : removePrivateCopy)(journal, file);
      if (unsettled) {
        return unsettled;
      }
    }
    await Effect.runPromise(
      pruneRenameDirectories(
        parentDirectories(
          root,
          journal.files.map((file) => file.path),
          !committed,
        ),
      ),
    );
  }

  /** Reconcile private copies and old links without deleting replaced files. */
  async function reconcileDetach(id: string, unfinished: Map<Entry, Unsettled[]>) {
    const receipt = pendingDetach(id);
    if (!receipt) {
      return;
    }
    const journal = JSON.parse(receipt.result ?? "null") as DetachJournal;
    const { committed, previousRoot, root } = journal;
    const [current, stale] = committed ? [root, previousRoot] : [previousRoot, root];
    const entry = state.entries.get(receipt.target);
    if (entry?.detail.savePath === current) {
      const paths = journal.files.map((file) => join(stale, file.path));
      unfinished.set(entry, [{ paths, reason: interruptedFileReasons.storage }]);
      const unsettled = await removeDetachedFiles(journal, stale);
      if (unsettled) {
        unfinished.set(entry, [unsettled]);
        return problem(409, { detail: unsettled.reason });
      }
    }
    db.update(operationReceipts)
      .set({ completedAt: Date.now(), status: committed ? "done" : "failed" })
      .where(eq(operationReceipts.id, id))
      .run();
  }

  function pendingDetach(id: string) {
    const receipt = db.select().from(operationReceipts).where(eq(operationReceipts.id, id)).get();
    return receipt?.status === "pending" ? receipt : null;
  }

  function reserveDetachedFiles(id: string) {
    const receipt = pendingDetach(id);
    const journal = JSON.parse(receipt?.result ?? "null") as DetachJournal | null;
    if (receipt && journal) {
      reserveJournal(
        id,
        journal.files.map(({ path }) => ({
          id: receipt.target,
          path: join(journal.previousRoot, path),
        })),
      );
    }
  }

  async function finishDetachJournal(id: string) {
    const refused = await settleJournal(id, (unfinished) => reconcileDetach(id, unfinished));
    if (!pendingDetach(id)) {
      releaseJournal(id);
    }
    return refused;
  }

  /** Copies one shared file into private storage, journaling the copy before writing it. */
  const copyPrivateFile = Effect.fnUntraced(function* (
    id: string,
    journal: DetachJournal,
    source: { path: string; root: string },
    target: { path: string; root: string },
  ) {
    const sourcePath = storagePath(source.root, source.path);
    const targetPath = storagePath(target.root, target.path);
    if (sourcePath instanceof ElysiaStatus) {
      return sourcePath;
    }
    if (targetPath instanceof ElysiaStatus) {
      return targetPath;
    }
    const stored = yield* Effect.tryPromise(() => storedFile(sourcePath));
    if (!stored) {
      return;
    }
    if (!stored.isFile()) {
      return problem(409, { detail: "Only regular files can be separated before repair" });
    }
    yield* Effect.tryPromise(() => mkdir(dirname(targetPath), { recursive: true }));
    using descriptor = new DisposableStack();
    const copy = yield* Effect.try(() => openSync(targetPath, "wx"));
    descriptor.defer(() => closeSync(copy));
    const copiedIdentity = yield* Effect.try(() =>
      exactStats(fstatSync(copy), () => fstatSync(copy, { bigint: true })),
    );
    journal.files.push({
      copy: fileIdentity(copiedIdentity),
      path: target.path,
      source: {
        ...fileIdentity(stored),
        mtimeMs: stored.mtimeMs,
        size: stored.size,
      },
    });
    db.update(operationReceipts)
      .set({ result: JSON.stringify(journal) })
      .where(eq(operationReceipts.id, id))
      .run();
    yield* Effect.tryPromise(() => settled(db));
    yield* Effect.tryPromise(() =>
      process.platform === "darwin"
        ? pipeline(
            createReadStream(sourcePath, { highWaterMark: copyChunkBytes }),
            createWriteStream(targetPath, { flags: "r+" }),
          )
        : copyFile(sourcePath, targetPath),
    );
    yield* Effect.tryPromise(() => chmod(targetPath, 0o600));
    yield* Effect.tryPromise(() => syncPath(targetPath, "r+"));
    const copied = yield* inspectReuseFile(target.root, target.path);
    if (!sameIdentity(copied, copiedIdentity) || copied.size !== stored.size) {
      return problem(409, {
        detail: "Private storage changed while copying; shared data was preserved",
      });
    }
  });

  /** Copies every file into a private folder, then commits the entry to it with the journal. */
  const separateStorage = Effect.fnUntraced(function* (
    entry: Entry,
    id: string,
    previous: { identity: Entry["storageRoot"]; root: string },
    progress: { journal: DetachJournal | null },
  ) {
    const previousRootIdentity = yield* Effect.tryPromise(() =>
      storageRoot(previous.root, previous.identity),
    );
    const root = yield* Effect.tryPromise(() => mkdtemp(join(previous.root, ".tofu-private-")));
    const rootIdentity = yield* Effect.tryPromise(() => storageRoot(root, null));
    const journal: DetachJournal = {
      committed: false,
      files: [],
      previousRoot: previous.root,
      previousRootIdentity,
      root,
      rootIdentity,
    };
    progress.journal = journal;
    db.insert(operationReceipts)
      .values({
        createdAt: Date.now(),
        id,
        kind: "detach",
        result: JSON.stringify(journal),
        status: "pending",
        target: entry.detail.id,
      })
      .run();
    yield* Effect.tryPromise(() => settled(db));
    for (const file of entry.detail.files) {
      const copied = yield* copyPrivateFile(
        id,
        journal,
        { path: file.path, root: previous.root },
        { path: file.path, root },
      );
      if (copied instanceof ElysiaStatus) {
        return copied;
      }
    }
    yield* Effect.promise(() =>
      syncFolders([
        ...parentDirectories(
          root,
          journal.files.map((file) => file.path),
          true,
        ),
        previous.root,
      ]),
    );
    entry.detail.savePath = root;
    entry.storageRoot = rootIdentity;
    entry.openedFiles = undefined;
    entry.placed = undefined;
    entry.storageFiles = [];
    entry.readOnly = false;
    durableTransaction(db, (tx) => {
      save(entry, tx);
      tx.update(operationReceipts)
        .set({ result: JSON.stringify({ ...journal, committed: true }) })
        .where(eq(operationReceipts.id, id))
        .run();
    });
    journal.committed = true;
    reserveDetachedFiles(id);
    changed("state");
  });

  async function detachShared(entry: Entry) {
    const id = `detach:${crypto.randomUUID()}`;
    const progress: { journal: DetachJournal | null } = { journal: null };
    const previous = {
      files: entry.storageFiles,
      identity: entry.storageRoot,
      openedFiles: entry.openedFiles,
      placed: entry.placed,
      root: entry.detail.savePath,
    };
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      if (!progress.journal) {
        return;
      }
      if (!progress.journal.committed) {
        entry.detail.savePath = previous.root;
        entry.storageRoot = previous.identity;
        entry.openedFiles = previous.openedFiles;
        entry.placed = previous.placed;
        entry.storageFiles = previous.files;
        entry.readOnly = true;
      }
      await finishDetachJournal(id);
    });
    // Copy failures leave shared data untouched and are reported as a conflict.
    const result = await Effect.runPromise(
      Effect.result(separateStorage(entry, id, previous, progress).pipe(Effect.scoped)),
    );
    if (Result.isFailure(result)) {
      logOperation("error", {
        component: "storage",
        dataDir: engineOptions.dataDir,
        error: result.failure,
        operation: "detach",
      });
      return problem(409, {
        detail:
          "Unable to create private storage for repair. Check disk space and permissions; shared data was preserved.",
      });
    }
    return result.success;
  }

  async function incompleteFiles({ detail, metadata, storageRoot: expected }: Entry) {
    const observed = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise(async () => {
          await storageRoot(detail.savePath, expected);
          const parsed = await parseMetainfo(Buffer.from(metadata ?? "", "base64"));
          const files = detail.files
            .filter(({ index }) => !hasPadding(parsed, index))
            .map((file) => ({
              file,
              size: lstatSync(join(detail.savePath, file.path), { throwIfNoEntry: false })?.size,
            }));
          return {
            absent: files.find(({ file, size }) => file.priority === "skip" && size === undefined),
            lost: files
              .filter(({ file, size }) => file.priority !== "skip" && (size ?? -1) < file.length)
              .map(({ file }) => file),
          };
        }),
      ),
    );
    return Result.isSuccess(observed) ? observed.success : { absent: undefined, lost: [] };
  }

  async function sharedDamage(entry: Entry) {
    const { storageIssue } = entry.detail;
    const { absent, lost } = await incompleteFiles(entry);
    if (lost.length > 0) {
      return lost;
    }
    if (absent) {
      const message = uncheckedMessage(absent.file.name);
      if (storageIssue) {
        await blockStorage(entry, { ...storageIssue, message });
      }
      return problem(409, { detail: message });
    }
    const verified = await verifyData(entry);
    return verified instanceof ElysiaStatus ? verified : unfinishedSelection(entry);
  }

  async function repairShared(entry: Entry) {
    const { storageIssue } = entry.detail;
    entry.readOnly = true;
    await stop(entry);
    const damaged = await sharedDamage(entry);
    if (damaged instanceof ElysiaStatus) {
      return damaged;
    }
    if (damaged.length === 0) {
      return;
    }
    if (storageIssue && !repairableIssues.has(storageIssue.kind)) {
      const issue = damagedIssue(entry.detail, damaged);
      await blockStorage(entry, issue);
      return problem(409, { detail: issue.message });
    }
    await stop(entry);
    const separated = await detachShared(entry);
    if (separated instanceof ElysiaStatus) {
      return separated;
    }
    return entry.hold ? heldProblem() : await verifyData(entry);
  }

  function repair(id: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    return checkedOperation(entry, async () => {
      if (!entry.storageClaimed) {
        return problem(409, { detail: "Locate the files of this torrent before repairing it" });
      }
      const linked = Effect.runSync(Effect.result(Effect.try(() => sharesFiles(entry))));
      const shared = entry.readOnly || (Result.isSuccess(linked) && linked.success);
      const verified = shared ? await repairShared(entry) : await verifyData(entry);
      if (verified instanceof ElysiaStatus) {
        return verified;
      }
      claimFiles(entry, (file) => file.priority !== "skip");
      entry.detail.storageIssue = null;
      entry.detail.error = null;
    });
  }

  function assertLocation(entry: Entry, path: string) {
    const reserved = storageReservations(new Set([entry]));
    if (reserved instanceof ElysiaStatus) {
      return reserved;
    }
    for (const file of entry.detail.files) {
      const target = storagePath(path, file.path);
      if (target instanceof ElysiaStatus) {
        return target;
      }
      const key = reserved.key(path, file.path);
      if (key instanceof ElysiaStatus) {
        return key;
      }
      const owner = reserved.get(key);
      if (owner) {
        return problem(409, {
          detail: `These files are already used by another torrent: ${torrentLabel(owner.detail)}. Choose another folder.`,
        });
      }
    }
  }

  /** The storage root of a candidate folder whose files no other torrent claims. */
  async function locationRoot(entry: Entry, id: string, path: string) {
    // An unreachable or conflicting folder is reported with its storage cause.
    const location = await Effect.runPromise(
      Effect.result(
        Effect.gen(function* () {
          const root = yield* Effect.tryPromise({
            catch: (cause) => cause,
            try: () => storageRoot(path, null),
          });
          const denied = yield* Effect.try({
            catch: (cause) => cause,
            try: () => assertLocation(entry, path),
          });
          return denied instanceof ElysiaStatus ? denied : root;
        }),
      ),
    );
    if (Result.isFailure(location)) {
      return problem(409, {
        detail: storageFailure(location.failure, [], {
          dataDir: engineOptions.dataDir,
          savePath: path,
          torrentId: id,
        }).message,
      });
    }
    return location.success;
  }

  function locationPoint(entry: Entry) {
    const { detail } = entry;
    const claim = {
      openedFiles: entry.openedFiles,
      placed: entry.placed,
      completion: entry.completion,
      finalRoot: entry.finalRoot,
      readOnly: entry.readOnly,
      storageClaimed: entry.storageClaimed,
      storageFiles: entry.storageFiles,
      storageRoot: entry.storageRoot,
      validateRetained: entry.validateRetained,
    };
    const shown = structuredClone({
      completedAt: detail.completedAt,
      downloaded: detail.downloaded,
      error: detail.error,
      eta: detail.eta,
      files: detail.files,
      finalPath: detail.finalPath,
      moveError: detail.moveError,
      pieceMap: detail.pieceMap,
      pieces: detail.pieces,
      progress: detail.progress,
      savePath: detail.savePath,
      storageIssue: detail.storageIssue,
      verifiedPieces: detail.verifiedPieces,
    });
    return () => {
      entry.locating = false;
      entry.otherClaim = undefined;
      Object.assign(entry, claim);
      Object.assign(detail, shown);
      save(entry);
    };
  }

  async function verifyLocation(entry: Entry, path: string, root: StorageIdentity) {
    using rollback = new DisposableStack();
    rollback.defer(locationPoint(entry));
    const checked = assertLocation(entry, path);
    if (checked instanceof ElysiaStatus) {
      return checked;
    }
    save(entry);
    entry.locating = true;
    if (entry.storageClaimed) {
      entry.otherClaim = {
        paths: entry.detail.files.map((file) => file.path),
        savePath: entry.storageRoot?.canonicalPath ?? entry.detail.savePath,
      };
    }
    const { completion } = entry;
    entry.completion = "announced";
    entry.detail.finalPath = null;
    entry.detail.moveError = null;
    entry.finalRoot = null;
    entry.detail.savePath = path;
    entry.storageRoot = root;
    entry.openedFiles = undefined;
    entry.placed = undefined;
    entry.storageFiles = [];
    entry.storageClaimed = true;
    entry.validateRetained = false;
    const verified = await verifyData(entry);
    if (verified instanceof ElysiaStatus) {
      return verified;
    }
    if (!verifiedSelection(entry)) {
      entry.completion = completion;
    }
    rollback.move();
    entry.locating = false;
    entry.otherClaim = undefined;
  }

  function locate(id: string, downloadPath: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    if (!isAbsolute(downloadPath)) {
      return problem(400, { detail: "The folder must be an absolute path" });
    }
    const path = resolvePath(downloadPath);
    return checkedOperation(entry, async () => {
      const root = await locationRoot(entry, id, path);
      if (root instanceof ElysiaStatus) {
        return root;
      }
      const proven = provenBytes(entry);
      await stop(entry);
      const verified = await verifyLocation(entry, path, root);
      if (verified instanceof ElysiaStatus) {
        return verified;
      }
      if (await keptSelection(entry, proven)) {
        entry.detail.storageIssue = null;
        entry.detail.error = null;
      } else {
        entry.provenBytes = proven;
        entry.detail.storageIssue = {
          detectedAt: Date.now(),
          kind: "modified-files",
          message:
            "Some selected data is missing or invalid in this folder. Repair the download to continue.",
          paths: entry.detail.files
            .filter((file) => file.priority !== "skip" && file.progress !== 1)
            .map((file) => file.path),
        };
        entry.detail.error = entry.detail.storageIssue.message;
      }
    });
  }

  return {
    finishDetachJournal,
    locate,
    queueVerification,
    repair,
    reserveDetachedFiles,
    resumeUnfinishedChecks,
    verify,
    verifyAdopted,
  };
}
