import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import { createLogger } from "evlog";

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import { buildDetail, refreshFiles, savedProgress, summarizeTorrent } from "./entries";
import type { ExactStats } from "./file-identity";
import {
  fileIdentity,
  keepsNumber,
  sameIdentity,
  sameNumber,
  withCurrentNumber,
} from "./file-identity";
import { missingPieceLayersMessage, parseMetainfo } from "./metainfo";
import type { NativeTorrent as Torrent } from "./native";
import type { TorrentPersistence } from "./persistence";
import type { TorrentStart } from "./start";
import { currentFiles } from "./start";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import {
  datedLate,
  engineCode,
  filesInUseMessage,
  flushedFile,
  onNetworkShare,
  reopenedDate,
  settleDate,
  storageFailure,
  storageFileChanged,
  storageRoot,
} from "./storage";
import {
  changedSinceSeen,
  claimFiles,
  datedWhenClosed,
  enginePartsFiles,
  foreignFile,
  forgetSeen,
  recordedFile,
  recordedFiles,
  settleClosedFiles,
  storagePath,
  storedFile,
  unselectedRecords,
  writesFinishedFile,
} from "./storage-paths";
import type { TorrentTransfers } from "./transfers";
import type { FileStats, TorrentDetail } from "./types";

const retriedStorageCodes = new Set(["ENOENT", "ENODEV", "EIO"]);

const refusedChecks = new Map<unknown, "damaged" | "in-use" | "oversized">([
  ["FileTooLarge", "oversized"],
  ["HardLinkUnsupported", "damaged"],
  ["WouldBlock", "in-use"],
]);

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
  const parsed = await parseMetainfo(Buffer.from(metadata ?? "", "base64"));
  const { lastPieceLength = 0, pieceLength, pieces } = parsed;
  const files = detail.files.map((file) => {
    const start = parsed.files?.[file.index]?.offset ?? 0;
    return { end: start + file.length, path: join(detail.savePath, file.path), start };
  });
  const own = files[index];
  if (!(own && pieceLength && pieces)) {
    return false;
  }
  const length = (pieces.length - 1) * pieceLength + lastPieceLength;
  for (let piece = Math.floor(own.start / pieceLength); piece * pieceLength < own.end; piece += 1) {
    if (verifying?.signal.aborted) {
      return false;
    }
    const from = piece * pieceLength;
    const to = Math.min(from + pieceLength, length);
    const hash = new Bun.CryptoHasher("sha1");
    let hashed = from;
    for (const { end, path, start } of files.filter((file) => file.start < to && file.end > from)) {
      const [first, last] = [Math.max(from, start), Math.min(to, end)];
      hash.update(new Uint8Array(first - hashed));
      if (existsSync(path)) {
        const range = Bun.file(path).slice(first - start, last - start);
        // biome-ignore lint/performance/noAwaitInLoops: The bytes of a piece are hashed in order.
        hash.update(await range.bytes());
      }
      hashed = last;
    }
    hash.update(new Uint8Array(to - hashed));
    if (hash.digest("hex") === pieces[piece]) {
      return true;
    }
  }
  return false;
}

async function onlyInPartsFile(
  { detail: { files, id, savePath }, placed }: Entry,
  file: FileStats,
  before: StoredFileIdentity | undefined,
) {
  if (before || (file.progress === 1 && placed?.[file.index])) {
    return false;
  }
  const paths = files.map(({ path }) => path);
  return (await enginePartsFiles(savePath, id, paths)).length > 0;
}

function holdsData(
  { placed, torrent }: Entry,
  file: TorrentDetail["files"][number],
  before: StoredFileIdentity | undefined,
) {
  const beingWritten = placed?.[file.index] === false || (!before && torrent?.selecting === true);
  return file.priority !== "skip" && !beingWritten && Boolean(file.downloaded || before);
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

function retainedIdentity(
  recorded: StoredFileIdentity,
  { path, stored }: { path: string; stored: ExactStats },
): StoredFileIdentity | null {
  const before = withCurrentNumber(recorded, stored, path);
  const unchanged = sameContent(before, stored) || grownFile(before, { path, stored });
  if (!(stored.isFile() && sameNumber(stored, before) && unchanged)) {
    return null;
  }
  const { birthtimeMs, mtimeMs, size } = stored;
  const proven = Boolean(before.birthtimeMs) || keepsNumber(path, stored);
  return { ...before, birthtimeMs, mtimeMs, size, verified: proven ? before.verified : undefined };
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
    ((recorded.verified !== false && datedWhenClosed(entry, stored)) ||
      (datedLate(recorded, stored) &&
        (!entry.torrent || entry.datedAt !== undefined) &&
        (await onNetworkShare(path))));
  return dated ? { ...recorded, complete: false, verified: false } : recorded;
}

async function observedIdentity(
  file: TorrentDetail["files"][number],
  stored: ExactStats,
  {
    before,
    entry,
    flushed,
    path,
    unchecked,
    written,
  }: {
    before?: StoredFileIdentity;
    entry: Entry;
    flushed?: boolean;
    path: string;
    unchecked: boolean;
    written: boolean;
  },
): Promise<StoredFileIdentity> {
  if (written) {
    await settleDate(path, stored);
  }
  const verified = before?.verified === true && recordedFile(before, path);
  const finished = file.progress === 1 && !unchecked;
  const undated = finished && !before?.complete && (await onNetworkShare(path));
  const sharedAt = undated && flushed ? await reopenedDate(path) : null;
  const edited = !before?.complete && (await changedSinceSeen(entry, { file, path, stored }));
  const moved = edited || (sharedAt !== null && sharedAt !== stored.mtimeMs);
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

async function recordBeforeCheck(
  file: StoredFileIdentity,
  { before, recorded }: Partial<Record<"before" | "recorded", StoredFileIdentity>>,
  savePath: string,
) {
  if (!before) {
    return file;
  }
  const kept = sameNumber(before, file) && before.size === file.size;
  if (kept && before.mtimeMs === file.mtimeMs) {
    const known = recorded?.complete === true && recorded.mtimeMs === file.mtimeMs;
    return { ...file, complete: file.complete || known };
  }
  return kept && datedLate(before, file) && (await onNetworkShare(savePath))
    ? { ...file, verified: false }
    : { ...before, complete: true };
}

async function flushFinishedFile(entry: Entry, file: TorrentDetail["files"][number]) {
  const path = storagePath(entry.detail.savePath, file.path);
  if (path instanceof ElysiaStatus || (await flushedFile(path))) {
    return;
  }
  const found = await Effect.runPromise(Effect.result(Effect.tryPromise(() => storedFile(path))));
  const stored = Result.getOrUndefined(found);
  const observed =
    stored &&
    (await observedIdentity(file, stored, {
      entry,
      path,
      unchecked: entry.torrent?.ready === false,
      written: false,
    }));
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
  const { blockStorage, recordOpened, serial, stop } = parts.transfers;

  async function inspectFiles(
    entry: Entry,
    {
      dated,
      recorded: known = entry.storageFiles,
    }: { dated?: ReadonlySet<string>; recorded?: StoredFileIdentity[] } = {},
  ) {
    const { detail } = entry;
    const missing: string[] = [];
    const modified: string[] = [];
    const previous = new Map(known.map((file) => [file.path, file]));
    const unselected = new Map(
      unselectedRecords(entry).map(({ record }) => [record.path, [record]]),
    );
    const observed: StoredFileIdentity[] = [];
    const starting = entry.torrent?.ready === false;
    for (const file of detail.files) {
      const recorded = previous.get(file.path);
      if (!holdsData(entry, file, recorded)) {
        observed.push(...(unselected.get(file.path) ?? []));
        continue;
      }
      const path = storagePath(detail.savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const stored = await storedFile(path);
      if (!stored) {
        if (!(await onlyInPartsFile(entry, file, recorded))) {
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
          entry,
          flushed: dated?.has(file.path),
          path,
          unchecked: starting && recorded?.complete === false,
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
    } else if (entry.storageClaimed) {
      const recorded = recordedFiles(entry);
      if (observed.some(({ complete, path }) => complete && !recorded.get(path)?.complete)) {
        entry.datedAt = Date.now();
      }
      entry.storageFiles = observed;
      forgetSeen(entry);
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

  function stalledProblem() {
    return problem(408, {
      detail: "Verification stopped after 60 seconds without progress",
    });
  }

  function progressOfEveryCheck() {
    return [...state.entries.values()].flatMap(({ torrent }) =>
      torrent && !torrent.ready ? [torrent.progress, torrent.pieces] : [],
    );
  }

  /** Hashes the checking torrent, then records the identity of every verified file. */
  const awaitVerification = Effect.fnUntraced(function* (
    entry: Entry,
    torrent: Torrent,
    known: Record<"before" | "recorded", Map<string, StoredFileIdentity>>,
  ) {
    const outcome = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => verificationOutcome(torrent, entry.verifying?.signal, progressOfEveryCheck),
    }).pipe(
      Effect.catch((cause) => {
        const refusal = refusedChecks.get(engineCode(cause));
        return refusal ? Effect.succeed(refusal) : Effect.fail(cause);
      }),
    );
    if (outcome !== "ready") {
      yield* Effect.promise(() => stop(entry));
      const { downloaded, length } = entry.detail;
      entry.detail.progress =
        downloaded === null || length === 0 ? null : savedProgress(entry.detail);
      switch (outcome) {
        case "closed":
          return interruptedProblem();
        case "damaged":
          return;
        case "in-use":
          return filesInUseProblem(entry);
        case "oversized":
          return oversizedProblem(entry);
        default:
          return stalledProblem();
      }
    }
    buildDetail(entry);
    const inspected = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => inspectFiles(entry, { recorded: [] }),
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
    const { files, savePath } = entry.detail;
    const finished = new Set(
      files
        .filter(({ priority, progress }) => priority !== "skip" && progress === 1)
        .map(({ path }) => path),
    );
    entry.storageFiles = yield* Effect.tryPromise(() =>
      Promise.all(
        entry.storageFiles.map((file) =>
          finished.has(file.path)
            ? recordBeforeCheck(
                file,
                { before: known.before.get(file.path), recorded: known.recorded.get(file.path) },
                savePath,
              )
            : file,
        ),
      ),
    );
    entry.detail.verificationError = null;
  });

  async function claimVerified(entry: Entry) {
    const matching = new Set<string>();
    const records = recordedFiles(entry);
    const unknown = entry.detail.files.filter(
      (file) => file.priority === "skip" && foreignFile(entry, file, records),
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
    const before = currentFiles(entry);
    const recorded = recordedFiles(entry);
    if (client) {
      await attachTorrent(entry, client, { checking: true, files: before, inTurn: false });
    }
    const { torrent } = entry;
    if (!torrent) {
      return problem(409, { detail: entry.detail.error ?? "Unable to verify" });
    }
    if (torrent.missingPieceLayers) {
      await stop(entry);
      return problem(409, { detail: missingPieceLayersMessage });
    }
    // A native verification failure stops the torrent and records its error before propagating.
    const verified = await Effect.runPromise(
      awaitVerification(entry, torrent, { before, recorded }).pipe(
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
    const identities = recordedFiles(entry);
    const expected = new Map<string, number>();
    for (const file of entry.detail.files) {
      const recorded = identities.get(file.path);
      if (!holdsData(entry, file, recorded)) {
        continue;
      }
      const path = storagePath(entry.detail.savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Validate each file before rebinding storage.
      const stored = await storedFile(path);
      const retained = recorded && stored && retainedIdentity(recorded, { path, stored });
      if (
        !retained ||
        stored.dev !== root.dev ||
        (file.downloaded === null && !retained.complete)
      ) {
        return false;
      }
      identities.set(file.path, retained);
      expected.set(file.path, file.downloaded ?? (retained.complete ? file.length : 0));
    }
    return expected.size > 0 && { expected, identities };
  }

  function liftStorageIssue({ detail, validateRetained }: Entry, expected: Map<string, number>) {
    for (const file of detail.files) {
      const retained = expected.get(file.path) ?? file.downloaded ?? 0;
      file.downloaded = validateRetained ? 0 : retained;
      file.progress = file.length ? file.downloaded / file.length : 1;
    }
    detail.downloaded = detail.files.reduce((sum, file) => sum + (file.downloaded ?? 0), 0);
    detail.progress = savedProgress(detail);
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
    const retained = await retainedFiles(entry, root);
    if (retained === false || retained instanceof ElysiaStatus) {
      return retained;
    }
    await stop(entry);
    const { detail } = entry;
    entry.storageRoot = root;
    entry.storageFiles = [...retained.identities.values()].map((file) => ({
      ...file,
      dev: root.dev,
    }));
    if (detail.storageIssue) {
      liftStorageIssue(entry, retained.expected);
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
    if (recovered || detail.storageIssue) {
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
      try: () => inspectFiles(entry, { dated }),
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
    if (settleClosedFiles(entry)) {
      save(entry);
    }
    if (entry.redate) {
      return;
    }
    const detail = summarizeTorrent(entry);
    if (entry.torrent?.ready) {
      refreshFiles(entry, entry.torrent);
      recordOpened(entry);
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
      const recorded = recordedFiles(entry);
      return entry.detail.files.filter(
        (file) =>
          file.progress === 1 &&
          !dated.has(file.path) &&
          holdsData(entry, file, recorded.get(file.path)),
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
    if (!(file && holdsData(entry, file, before))) {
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
