import { existsSync } from "node:fs";
import { join } from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import { createLogger } from "evlog";

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import { buildDetail, refreshFiles, summarizeTorrent } from "./entries";
import type { ExactStats } from "./file-identity";
import {
  fileIdentity,
  keepsNumber,
  sameIdentity,
  sameNumber,
  withCurrentNumber,
} from "./file-identity";
import { missingPieceLayersMessage } from "./metainfo";
import type { NativeTorrent as Torrent } from "./native";
import type { TorrentPersistence } from "./persistence";
import type { TorrentStart } from "./start";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import {
  datedWhenClosed,
  flushedFile,
  onNetworkShare,
  reopenedDate,
  settleDate,
  storageFailure,
  storageFileChanged,
  storageRoot,
} from "./storage";
import {
  ownsPartsFile,
  recordedFile,
  recordedFiles,
  storagePath,
  storedFile,
  writesFinishedFile,
} from "./storage-paths";
import type { TorrentTransfers } from "./transfers";
import type { TorrentDetail } from "./types";

const retriedStorageCodes = new Set(["ENOENT", "ENODEV", "EIO"]);

function verificationOutcome(
  torrent: Torrent,
  interruption: AbortSignal | undefined,
  progress: () => unknown[],
) {
  return new Promise<"ready" | "timeout" | "closed">((resolve, reject) => {
    let previous = progress();
    let idleTicks = 0;
    const cleanup = () => {
      clearInterval(timer);
      interruption?.removeEventListener("abort", closed);
      torrent.off("error", failed);
      torrent.off("ready", ready);
      torrent.off("close", closed);
    };
    const timer = setInterval(() => {
      const current = progress();
      const idle =
        current.length === previous.length &&
        current.every((value, index) => value === previous[index]);
      previous = current;
      idleTicks = idle ? idleTicks + 1 : 0;
      if (idleTicks === 120) {
        cleanup();
        resolve("timeout");
      }
    }, 500);
    const ready = () => {
      cleanup();
      resolve("ready");
    };
    const failed = (error: Error | string) => {
      cleanup();
      reject(error instanceof Error ? error : new Error(error));
    };
    const closed = () => {
      cleanup();
      resolve("closed");
    };
    torrent.once("ready", ready);
    torrent.once("error", failed);
    torrent.once("close", closed);
    interruption?.addEventListener("abort", closed);
    if (interruption?.aborted) {
      closed();
    }
  });
}

async function onlyInPartsFile(
  { files, id, savePath }: TorrentDetail,
  before: StoredFileIdentity | undefined,
) {
  if (before) {
    return false;
  }
  const folder = join(savePath, files[0]?.path.split("/")[0] ?? "");
  const old = join(folder, ".zigtorrent.parts");
  return (
    existsSync(join(folder, `.zigtorrent-${id}.parts`)) ||
    (existsSync(old) && (await ownsPartsFile(old, id)))
  );
}

const sameContent = (before: StoredFileIdentity, stored: ExactStats) =>
  before.size === stored.size && before.mtimeMs === stored.mtimeMs;

function grownFile(
  before: StoredFileIdentity,
  { path, stored }: { path: string; stored: ExactStats },
) {
  return (
    !before.complete &&
    before.size <= stored.size &&
    Boolean(before.birthtimeMs) &&
    before.birthtimeMs === stored.birthtimeMs &&
    !keepsNumber(path, stored)
  );
}

async function recordBeforeLateDate(
  entry: Entry,
  file: StoredFileIdentity | undefined,
  { finished, path, stored }: { finished: boolean; path: string; stored: ExactStats },
) {
  const recorded = file && withCurrentNumber(file, stored, path);
  const dated =
    recorded &&
    (recorded.complete || (finished && !entry.torrent)) &&
    recorded.mtimeMs !== stored.mtimeMs &&
    ((recorded.verified !== false && Boolean(entry.torrent?.received) && datedWhenClosed(stored)) ||
      ((!entry.torrent || entry.datedAt !== undefined) && (await onNetworkShare(path))));
  return dated ? { ...recorded, complete: false, verified: false } : recorded;
}

async function observedIdentity(
  file: TorrentDetail["files"][number],
  stored: ExactStats,
  {
    before,
    flushed,
    path,
    written,
  }: { before?: StoredFileIdentity; flushed?: boolean; path: string; written: boolean },
): Promise<StoredFileIdentity> {
  if (written) {
    await settleDate(path, stored);
  }
  const verified = before?.verified === true && recordedFile(before, path);
  const finished = file.progress === 1;
  const undated = finished && !before?.complete && (await onNetworkShare(path));
  const sharedAt = undated && flushed ? await reopenedDate(path) : null;
  const moved = sharedAt !== null && sharedAt !== stored.mtimeMs;
  return {
    complete: finished && (flushed === true || !undated),
    ...fileIdentity(stored),
    birthtimeMs: stored.birthtimeMs,
    mtimeMs: sharedAt ?? stored.mtimeMs,
    path: file.path,
    size: stored.size,
    ...(moved || before?.verified !== undefined ? { verified: verified && !moved } : {}),
  };
}

async function flushFinishedFile(entry: Entry, file: TorrentDetail["files"][number]) {
  const path = storagePath(entry.detail.savePath, file.path);
  if (path instanceof ElysiaStatus || (await flushedFile(path))) {
    return;
  }
  const found = await Effect.runPromise(Effect.result(Effect.tryPromise(() => storedFile(path))));
  const stored = Result.getOrUndefined(found);
  const observed = stored && (await observedIdentity(file, stored, { path, written: false }));
  const recorded = recordedFiles(entry).get(file.path) ?? observed;
  if (recorded) {
    entry.storageFiles = [
      ...entry.storageFiles.filter((other) => other.path !== file.path),
      { ...recorded, verified: false },
    ];
  }
}

/** Storage identity checks, recovery after a remount, hash verification and the periodic sweep. */
export function storageInspection(
  ctx: EngineContext,
  parts: { persistence: TorrentPersistence; start: TorrentStart; transfers: TorrentTransfers },
) {
  const { options: engineOptions, state } = ctx;
  const { save } = parts.persistence;
  const { attachTorrent, startableClient } = parts.start;
  const { blockStorage, serial, stop } = parts.transfers;

  async function inspectFiles(entry: Entry, dated?: ReadonlySet<string>) {
    const { detail } = entry;
    const missing: string[] = [];
    const modified: string[] = [];
    const previous = new Map(entry.storageFiles.map((file) => [file.path, file]));
    const observed: StoredFileIdentity[] = [];
    for (const file of detail.files.filter(({ priority }) => priority !== "skip")) {
      const recorded = previous.get(file.path);
      if (!(file.downloaded || recorded)) {
        continue;
      }
      const path = storagePath(detail.savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const stored = await storedFile(path);
      if (!stored) {
        if (!(await onlyInPartsFile(detail, recorded))) {
          missing.push(file.path);
        }
        continue;
      }
      const before = await recordBeforeLateDate(entry, recorded, {
        finished: file.progress === 1,
        path,
        stored,
      });
      if (storageFileChanged(file, stored, before)) {
        modified.push(file.path);
      }
      observed.push(
        await observedIdentity(file, stored, {
          before,
          flushed: dated?.has(file.path),
          path,
          written: writesFinishedFile(entry, file, before),
        }),
      );
    }
    await recordFileIssues(entry, { missing, modified, observed });
  }

  /** Blocks the torrent on missing or modified files, or records the observed identities. */
  async function recordFileIssues(
    entry: Entry,
    files: { missing: string[]; modified: string[]; observed: StoredFileIdentity[] },
  ) {
    const { missing, modified, observed } = files;
    if (Date.now() - (entry.datedAt ?? 0) > 3000) {
      entry.datedAt = undefined;
    }
    if (missing.length) {
      await blockStorage(entry, {
        detectedAt: Date.now(),
        kind: "missing-files",
        message: modified.length
          ? "Downloaded files are missing or modified. Restore them or repair the download."
          : "Downloaded files are missing. Restore them or repair the download.",
        paths: [...missing, ...modified],
      });
    } else if (modified.length) {
      await blockStorage(entry, {
        detectedAt: Date.now(),
        kind: "modified-files",
        message: "Downloaded files were modified or truncated. Verify them or repair the download.",
        paths: modified,
      });
    } else {
      const recorded = recordedFiles(entry);
      if (observed.some(({ complete, path }) => complete && !recorded.get(path)?.complete)) {
        entry.datedAt = Date.now();
      }
      entry.storageFiles = observed;
    }
  }

  /** Rebinds the storage root and checks that every selected file is readable before hashing. */
  const preflightVerification = Effect.fnUntraced(function* (entry: Entry) {
    const previousRoot = entry.storageRoot;
    entry.storageRoot = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => storageRoot(entry.detail.savePath, entry.storageRoot),
    });
    if (previousRoot && !sameIdentity(previousRoot, entry.storageRoot)) {
      logOperation("info", {
        component: "storage",
        context: {
          expected: previousRoot,
          observed: entry.storageRoot,
          savePath: entry.detail.savePath,
          torrentId: entry.detail.id,
        },
        dataDir: engineOptions.dataDir,
        operation: "rebind",
      });
    }
    for (const file of entry.detail.files) {
      const path = yield* Effect.try({
        catch: (cause) => cause,
        try: () => storagePath(entry.detail.savePath, file.path),
      });
      if (path instanceof ElysiaStatus) {
        return path;
      }
      if (file.priority !== "skip") {
        yield* Effect.tryPromise({ catch: (cause) => cause, try: () => storedFile(path) });
      }
    }
  });

  function progressOfEveryCheck() {
    return [...state.entries.values()].flatMap(({ torrent }) =>
      torrent && !torrent.ready ? [torrent.progress, torrent.pieces] : [],
    );
  }

  /** Hashes the checking torrent, then records the identity of every verified file. */
  const awaitVerification = Effect.fnUntraced(function* (entry: Entry, torrent: Torrent) {
    const outcome = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => verificationOutcome(torrent, entry.verifying?.signal, progressOfEveryCheck),
    });
    if (outcome !== "ready") {
      yield* Effect.promise(() => stop(entry));
      const { downloaded, length } = entry.detail;
      entry.detail.progress = downloaded === null || length === 0 ? null : downloaded / length;
      if (outcome !== "timeout") {
        return problem(409, { detail: "Verification stopped before completion" });
      }
      return problem(408, {
        detail: torrent.checkWaiting
          ? "The check could not run. No file was changed. Try again later."
          : "Verification stopped after 60 seconds without progress",
      });
    }
    buildDetail(entry);
    entry.storageFiles = [];
    const inspected = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => inspectFiles(entry),
    });
    if (inspected instanceof ElysiaStatus) {
      yield* Effect.promise(() =>
        blockStorage(entry, {
          detectedAt: Date.now(),
          kind: "invalid-path",
          message: inspected.response.detail,
          paths: entry.detail.files.map((file) => file.path),
        }),
      );
      return inspected;
    }
    if (entry.torrent !== torrent) {
      return problem(409, {
        detail: entry.detail.storageIssue?.message ?? "Unable to verify storage",
      });
    }
  });

  async function verifyData(entry: Entry) {
    // Unavailable or unreadable storage becomes a storage issue instead of a failed request.
    const preflight = await Effect.runPromise(Effect.result(preflightVerification(entry)));
    if (Result.isFailure(preflight)) {
      const issue = storageFailure(
        preflight.failure,
        entry.detail.files.map((file) => file.path),
        {
          dataDir: engineOptions.dataDir,
          expected: entry.storageRoot,
          savePath: entry.detail.savePath,
          torrentId: entry.detail.id,
        },
      );
      await blockStorage(entry, issue);
      return problem(409, { detail: issue.message });
    }
    if (preflight.success instanceof ElysiaStatus) {
      return preflight.success;
    }
    await stop(entry);
    entry.storageFiles = entry.storageFiles.map((file) => ({ ...file, verified: false }));
    save(entry);
    const client = startableClient();
    if (client) {
      await attachTorrent(entry, client, { checking: true, inTurn: false });
    }
    const { torrent } = entry;
    if (!torrent) {
      return problem(500, { detail: "Unable to verify" });
    }
    if (torrent.missingPieceLayers) {
      await stop(entry);
      return problem(409, { detail: missingPieceLayersMessage });
    }
    // A native verification failure stops the torrent and records its error before propagating.
    return await Effect.runPromise(
      awaitVerification(entry, torrent).pipe(
        Effect.tapError((cause) =>
          Effect.promise(async () => {
            await stop(entry);
            entry.detail.error ??=
              cause instanceof Error ? cause.message : "Unable to verify storage";
            save(entry);
          }),
        ),
      ),
    );
  }

  /** The identities of retained files on a remounted volume, or false when any differs. */
  async function retainedFiles(entry: Entry, root: StorageIdentity) {
    const files = entry.detail.files.filter((file) => file.priority !== "skip");
    const identities = new Map(entry.storageFiles.map((file) => [file.path, file]));
    if (!files.length) {
      return false;
    }
    const expected = new Map<string, number>();
    for (const file of files) {
      const recorded = identities.get(file.path);
      const path = storagePath(entry.detail.savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Validate each file before rebinding storage.
      const stored = await storedFile(path);
      const before = recorded && stored && withCurrentNumber(recorded, stored, path);
      if (
        !(before && stored?.isFile()) ||
        stored.dev !== root.dev ||
        !sameNumber(stored, before) ||
        !(sameContent(before, stored) || grownFile(before, { path, stored })) ||
        (file.downloaded === null && !before.complete)
      ) {
        return false;
      }
      expected.set(file.path, file.downloaded ?? (before.complete ? file.length : 0));
    }
    return expected;
  }

  function liftStorageIssue({ detail }: Entry, expected: Map<string, number>) {
    for (const file of detail.files) {
      file.downloaded = expected.get(file.path) ?? file.downloaded ?? 0;
      file.progress = file.length ? file.downloaded / file.length : 1;
    }
    detail.downloaded = detail.files.reduce((sum, file) => sum + (file.downloaded ?? 0), 0);
    detail.progress = detail.length ? detail.downloaded / detail.length : 0;
    detail.storageIssue = null;
    detail.error = null;
  }

  async function recoverStorage(entry: Entry, root: StorageIdentity) {
    const previous = entry.storageRoot;
    if (
      !previous ||
      sameIdentity(previous, root) ||
      (keepsNumber(entry.detail.savePath, previous) && !sameNumber(previous, root)) ||
      !previous.canonicalPath ||
      previous.canonicalPath !== root.canonicalPath ||
      !entry.metadata ||
      !entry.storageClaimed
    ) {
      return false;
    }
    const expected = await retainedFiles(entry, root);
    if (expected === false || expected instanceof ElysiaStatus) {
      return expected;
    }
    await stop(entry);
    const { detail } = entry;
    entry.storageRoot = root;
    entry.storageFiles = entry.storageFiles.map((file) => ({
      ...file,
      dev: root.dev,
      verified: false,
    }));
    if (detail.storageIssue) {
      liftStorageIssue(entry, expected);
    }
    save(entry);
    logOperation("info", {
      component: "storage",
      context: { previous, root, savePath: detail.savePath, torrentId: detail.id },
      dataDir: engineOptions.dataDir,
      operation: "recovered",
    });
    return true;
  }

  /** The storage root, remount recovery and file identity checks of one torrent. */
  const inspectRoot = Effect.fnUntraced(function* (entry: Entry, dated?: ReadonlySet<string>) {
    const { detail } = entry;
    const root = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => storageRoot(detail.savePath, null),
    });
    const recovered = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => recoverStorage(entry, root),
    });
    if (recovered instanceof ElysiaStatus) {
      return recovered;
    }
    if (detail.storageIssue) {
      return;
    }
    if (entry.storageRoot && !sameIdentity(entry.storageRoot, root)) {
      yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () => storageRoot(detail.savePath, entry.storageRoot),
      });
    }
    entry.storageRoot = root;
    if (entry.validateRetained) {
      return;
    }
    const inspected = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => inspectFiles(entry, dated),
    });
    if (inspected instanceof ElysiaStatus) {
      yield* Effect.promise(() =>
        blockStorage(entry, {
          detectedAt: Date.now(),
          kind: "invalid-path",
          message: inspected.response.detail,
          paths: entry.detail.files.map((file) => file.path),
        }),
      );
      return inspected;
    }
  });

  async function inspectStorage(entry: Entry, dated?: ReadonlySet<string>) {
    if (entry.detail.storageIssue && entry.detail.storageIssue.kind !== "storage-unavailable") {
      return;
    }
    const detail = summarizeTorrent(entry);
    if (entry.torrent?.ready) {
      refreshFiles(entry, entry.torrent);
    }
    // Filesystem failures while inspecting this torrent's storage become its storage issue.
    const { storageFiles, storageRoot: recordedRoot } = entry;
    const inspected = await Effect.runPromise(Effect.result(inspectRoot(entry, dated)));
    if (Result.isSuccess(inspected)) {
      if (
        entry.storageRoot?.exactIno !== recordedRoot?.exactIno ||
        entry.storageFiles.some(({ exactIno }, index) => exactIno !== storageFiles[index]?.exactIno)
      ) {
        state.dirtyEntries.add(entry);
      }
      return inspected.success;
    }
    const { failure } = inspected;
    if (
      detail.storageIssue?.kind === "storage-unavailable" &&
      failure instanceof Error &&
      "code" in failure &&
      retriedStorageCodes.has(String(failure.code))
    ) {
      return;
    }
    await blockStorage(
      entry,
      storageFailure(
        failure,
        detail.files.map((file) => file.path),
        {
          dataDir: engineOptions.dataDir,
          expected: entry.storageRoot,
          savePath: detail.savePath,
          torrentId: detail.id,
        },
      ),
    );
  }

  async function flushFinishedFiles(entry: Entry) {
    const { detail, storageFiles } = entry;
    const dated = new Set(storageFiles.filter(({ complete }) => complete).map(({ path }) => path));
    const settled = detail.files.every(
      ({ path, priority }) => priority === "skip" || dated.has(path),
    );
    if (settled || detail.storageIssue || !(await onNetworkShare(detail.savePath))) {
      return dated;
    }
    const finishedFiles = () => {
      if (entry.torrent?.ready) {
        refreshFiles(entry, entry.torrent);
      }
      return entry.detail.files.filter(
        ({ path, priority, progress }) => progress === 1 && priority !== "skip" && !dated.has(path),
      );
    };
    if (entry.readOnly && entry.reuseOperationId) {
      return new Set([...dated, ...finishedFiles().map(({ path }) => path)]);
    }
    const deadline = Date.now() + 5000;
    for (let files = finishedFiles(); files.length; files = finishedFiles()) {
      for (const file of files) {
        if (state.closed || Date.now() >= deadline) {
          return dated;
        }
        dated.add(file.path);
        // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
        await flushFinishedFile(entry, file);
      }
    }
    return dated;
  }

  async function checkStorage() {
    for (const entry of state.entries.values()) {
      if (state.closed) {
        return;
      }
      if (
        !(entry.metadata && entry.storageClaimed) ||
        entry.moving ||
        entry.recording ||
        entry.verifying
      ) {
        continue;
      }
      // Serialize filesystem checks with pause, removal, and other lifecycle operations.
      // Each torrent's failure is reported here so the sweep continues with the next torrent.
      // biome-ignore lint/performance/noAwaitInLoops: A slow flush must not hold the torrent operation queue.
      const inspected = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({
            catch: (error) => error,
            try: async () => {
              const { savePath } = entry.detail;
              const flushing = flushFinishedFiles(entry);
              entry.flushing = flushing;
              const dated = await Promise.race([flushing, state.closing.promise]);
              if (!dated) {
                return;
              }
              return await serial(
                entry,
                async () =>
                  entry.recording
                    ? undefined
                    : await inspectStorage(
                        entry,
                        savePath === entry.detail.savePath ? dated : undefined,
                      ),
                { checkpoint: true },
              );
            },
          }),
        ),
      );
      if (Result.isFailure(inspected)) {
        const log = createLogger({
          component: "storage",
          error: inspected.failure,
          operation: "inspect",
        });
        log.setLevel("error");
        log.emit();
      }
    }
  }

  /** Starts the background storage sweep at most every 10 seconds. */
  function sweepStorage(now: number) {
    // Each check stats every downloaded file, so it must not run on every tick.
    if (state.storageCheck || now - state.lastStorageAt < 10_000) {
      return;
    }
    state.lastStorageAt = now;
    const pending = Promise.withResolvers<void>();
    state.storageCheck = pending.promise;
    const check = async () => {
      using completion = new DisposableStack();
      completion.defer(() => {
        state.storageCheck = null;
        pending.resolve();
      });
      // This timer boundary reports failures that have no awaiting caller.
      const checked = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({
            catch: (error) => error,
            try: () => checkStorage(),
          }),
        ),
      );
      if (Result.isFailure(checked)) {
        const log = createLogger({
          component: "storage",
          error: checked.failure,
          operation: "check",
        });
        log.setLevel("error");
        log.emit();
      }
    };
    void check();
  }

  /** Whether the requested file differs from what inspection last recorded for it. */
  async function requestedFileChanged(entry: Entry, index: number) {
    if (entry.detail.storageIssue) {
      // Only unavailable storage is retried by inspection; other issues already block reads.
      return entry.detail.storageIssue.kind === "storage-unavailable";
    }
    if (entry.torrent?.ready) {
      refreshFiles(entry, entry.torrent);
    }
    const file = entry.detail.files[index];
    const before = entry.storageFiles.find((item) => item.path === file?.path);
    if (!file || file.priority === "skip" || !(file.downloaded || before)) {
      return false;
    }
    // A failed observation is recorded with its cause by the full inspection.
    const observed = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise(async () => {
          const path = storagePath(entry.detail.savePath, file.path);
          return path instanceof ElysiaStatus ? path : await storedFile(path);
        }),
      ),
    );
    if (
      Result.isFailure(observed) ||
      observed.success instanceof ElysiaStatus ||
      !observed.success
    ) {
      return true;
    }
    return storageFileChanged(file, observed.success, before);
  }

  return { inspectStorage, requestedFileChanged, sweepStorage, verifyData };
}

export type StorageInspection = ReturnType<typeof storageInspection>;
