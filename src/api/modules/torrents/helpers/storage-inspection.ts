import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import { createLogger } from "evlog";
import parseTorrent from "parse-torrent";

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import { buildDetail, refreshFiles, summarizeTorrent } from "./entries";
import type { NativeTorrent as Torrent } from "./native";
import type { TorrentPersistence } from "./persistence";
import type { TorrentStart } from "./start";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import {
  engineCode,
  filesInUseMessage,
  storageFailure,
  storageFileChanged,
  storageRoot,
} from "./storage";
import {
  claimFiles,
  enginePartsFiles,
  foreignFile,
  storagePath,
  storedFile,
} from "./storage-paths";
import type { TorrentTransfers } from "./transfers";
import type { FileStats, TorrentDetail } from "./types";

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

async function matchesPiece({ detail, metadata, verifying }: Entry, { index }: FileStats) {
  const { pieceLength, pieces } = await parseTorrent(Buffer.from(metadata ?? "", "base64"));
  let length = 0;
  const files = detail.files.map((file) => {
    const start = length;
    length += file.length;
    return { end: length, path: join(detail.savePath, file.path), start };
  });
  const own = files[index];
  if (!(own && pieceLength && pieces)) {
    return false;
  }
  for (let piece = Math.floor(own.start / pieceLength); piece * pieceLength < own.end; piece += 1) {
    if (verifying?.signal.aborted) {
      return false;
    }
    const from = piece * pieceLength;
    const to = Math.min(from + pieceLength, length);
    const hash = new Bun.CryptoHasher("sha1");
    for (const file of files) {
      if (file.start < to && file.end > from && existsSync(file.path)) {
        const range = Bun.file(file.path).slice(Math.max(from - file.start, 0), to - file.start);
        // biome-ignore lint/performance/noAwaitInLoops: The bytes of a piece are hashed in order.
        hash.update(await range.bytes());
      }
    }
    if (hash.digest("hex") === pieces[piece]) {
      return true;
    }
  }
  return false;
}

async function onlyInPartsFile(
  { files, id, savePath }: TorrentDetail,
  before: StoredFileIdentity | undefined,
) {
  if (before) {
    return false;
  }
  const paths = files.map((file) => file.path);
  return (await enginePartsFiles(savePath, id, paths)).length > 0;
}

/** Storage identity checks, recovery after a remount, hash verification and the periodic sweep. */
export function storageInspection(
  ctx: EngineContext,
  parts: { persistence: TorrentPersistence; start: TorrentStart; transfers: TorrentTransfers },
) {
  const { options: engineOptions, state } = ctx;
  const { save } = parts.persistence;
  const { attachTorrent, startableClient } = parts.start;
  const { blockStorage, recordOpened, serial, stop } = parts.transfers;

  async function inspectFiles(entry: Entry) {
    const { detail } = entry;
    const missing: string[] = [];
    const modified: string[] = [];
    const previous = new Map(entry.storageFiles.map((file) => [file.path, file]));
    const observed: StoredFileIdentity[] = [];
    for (const file of detail.files) {
      const before = previous.get(file.path);
      if (file.priority === "skip" || !(file.downloaded || before)) {
        continue;
      }
      const path = storagePath(detail.savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const stored = await storedFile(path);
      if (!stored) {
        if (!(await onlyInPartsFile(detail, before))) {
          missing.push(file.path);
        }
        continue;
      }
      if (storageFileChanged(file, stored, before)) {
        modified.push(file.path);
      }
      observed.push({
        complete: file.progress === 1,
        dev: stored.dev,
        ino: stored.ino,
        mtimeMs: stored.mtimeMs,
        path: file.path,
        size: stored.size,
      });
    }
    await recordFileIssues(entry, { missing, modified, observed });
  }

  /** Blocks the torrent on missing or modified files, or records the observed identities. */
  async function recordFileIssues(
    entry: Entry,
    files: { missing: string[]; modified: string[]; observed: StoredFileIdentity[] },
  ) {
    const { missing, modified, observed } = files;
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
    } else if (entry.storageClaimed) {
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
    if (
      previousRoot &&
      (previousRoot.dev !== entry.storageRoot.dev || previousRoot.ino !== entry.storageRoot.ino)
    ) {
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

  function oversizedProblem(entry: Entry) {
    const { detail } = entry;
    const longer = detail.files.find(({ length, path }) => {
      const stored = lstatSync(join(detail.savePath, path), { throwIfNoEntry: false });
      return stored !== undefined && stored.size > length;
    });
    const message = `${longer ? `The file ${longer.path}` : "A file"} is longer than this torrent expects. Move it to another folder and try again, or remove the torrent and keep its files.`;
    detail.error = detail.storageIssue?.message ?? message;
    save(entry);
    return problem(409, { detail: message });
  }

  function filesInUseProblem(entry: Entry) {
    const { detail } = entry;
    const message = filesInUseMessage(detail.savePath);
    detail.error = detail.storageIssue?.message ?? message;
    save(entry);
    return problem(409, { detail: message });
  }

  function interruptedProblem() {
    return problem(409, { detail: "Verification stopped before completion" });
  }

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
    }).pipe(
      Effect.catchIf(
        (cause) => engineCode(cause) === "FileTooLarge",
        () => Effect.succeed("oversized" as const),
      ),
      Effect.catchIf(
        (cause) => engineCode(cause) === "WouldBlock",
        () => Effect.succeed("in-use" as const),
      ),
    );
    if (outcome !== "ready") {
      yield* Effect.promise(() => stop(entry));
      const { downloaded, length } = entry.detail;
      entry.detail.progress = downloaded === null || length === 0 ? null : downloaded / length;
      if (outcome === "oversized") {
        return oversizedProblem(entry);
      }
      if (outcome === "in-use") {
        return filesInUseProblem(entry);
      }
      if (outcome === "closed") {
        return interruptedProblem();
      }
      return problem(408, {
        detail: "Verification stopped after 60 seconds without progress",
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
    entry.detail.verificationError = null;
  });

  async function claimVerified(entry: Entry) {
    const matching = new Set<string>();
    const unknown = entry.detail.files.filter(
      (file) => file.priority === "skip" && foreignFile(entry, file),
    );
    for (const file of unknown) {
      // biome-ignore lint/performance/noAwaitInLoops: One file is read at a time.
      if (await matchesPiece(entry, file)) {
        matching.add(file.path);
      }
    }
    claimFiles(entry, (file) =>
      file.priority === "skip" ? matching.has(file.path) : Boolean(file.downloaded),
    );
  }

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
    if (entry.verifying?.signal.aborted) {
      return interruptedProblem();
    }
    const client = startableClient();
    if (client) {
      await attachTorrent(entry, client, true);
    }
    const { torrent } = entry;
    if (!torrent) {
      return problem(409, { detail: entry.detail.error ?? "Unable to verify" });
    }
    // A native verification failure stops the torrent and records its error before propagating.
    const verified = await Effect.runPromise(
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
    if (!(verified instanceof ElysiaStatus)) {
      await claimVerified(entry);
    }
    return verified;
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
      const before = identities.get(file.path);
      const path = storagePath(entry.detail.savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Validate each file before rebinding storage.
      const stored = await storedFile(path);
      if (
        !(before && stored?.isFile()) ||
        stored.dev !== root.dev ||
        stored.ino !== before.ino ||
        stored.size !== before.size ||
        stored.mtimeMs !== before.mtimeMs ||
        (file.downloaded === null && !before.complete)
      ) {
        return false;
      }
      expected.set(file.path, file.downloaded ?? (before.complete ? file.length : 0));
    }
    return expected;
  }

  function liftStorageIssue({ detail, validateRetained }: Entry, expected: Map<string, number>) {
    for (const file of detail.files) {
      const retained = expected.get(file.path) ?? file.downloaded ?? 0;
      file.downloaded = validateRetained ? 0 : retained;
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
      previous.dev === root.dev ||
      previous.ino !== root.ino ||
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
    entry.storageFiles = entry.storageFiles.map((file) => ({ ...file, dev: root.dev }));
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
  const inspectRoot = Effect.fnUntraced(function* (entry: Entry, detail: TorrentDetail) {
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
    if (recovered || detail.storageIssue) {
      return;
    }
    if (
      entry.storageRoot &&
      (entry.storageRoot.dev !== root.dev || entry.storageRoot.ino !== root.ino)
    ) {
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
  });

  async function inspectStorage(entry: Entry) {
    if (entry.detail.storageIssue && entry.detail.storageIssue.kind !== "storage-unavailable") {
      return;
    }
    const detail = summarizeTorrent(entry);
    if (entry.torrent?.ready) {
      refreshFiles(entry, entry.torrent);
      recordOpened(entry);
    }
    // Filesystem failures while inspecting this torrent's storage become its storage issue.
    const inspected = await Effect.runPromise(Effect.result(inspectRoot(entry, detail)));
    if (Result.isSuccess(inspected)) {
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

  async function checkStorage() {
    for (const entry of state.entries.values()) {
      if (state.closed) {
        return;
      }
      if (!(entry.metadata && entry.storageClaimed) || entry.moving || entry.verifying) {
        continue;
      }
      // Serialize filesystem checks with pause, removal, and other lifecycle operations.
      // Each torrent's failure is reported here so the sweep continues with the next torrent.
      // biome-ignore lint/performance/noAwaitInLoops: Each filesystem check shares the torrent operation queue.
      const inspected = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({
            catch: (error) => error,
            try: () => serial(entry, () => inspectStorage(entry), { checkpoint: true }),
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
