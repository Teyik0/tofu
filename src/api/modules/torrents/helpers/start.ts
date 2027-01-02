import { lstatSync } from "node:fs";
import { join } from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus } from "elysia";
import { createLogger } from "evlog";

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry, FinishedFile } from "./entries";
import { buildDetail, canonicalPath, refreshFiles } from "./entries";
import { exactLstatSync, fileIdentity, sameNumber } from "./file-identity";
import type { Metainfo } from "./metainfo";
import { hasPadding, parseMetainfo, repeatedPaddingMessage } from "./metainfo";
import type { NativeClient, NativeTorrent as Torrent } from "./native";
import type { TorrentTransport } from "./network";
import type { TorrentPersistence } from "./persistence";
import { torrentLabel } from "./projection";
import { watchTrackers } from "./stats";
import type { StoredFileIdentity } from "./storage";
import {
  damagedIssue,
  engineCode,
  filesInUseMessage,
  flushedFile,
  onNetworkShare,
  reopenedDate,
  settleDate,
  storageFailure,
} from "./storage";
import type { StoragePaths } from "./storage-paths";
import {
  bytesSharedWithLost,
  changedSinceSeen,
  claimFiles,
  finishedIdentity,
  foreignFile,
  forgetSeen,
  matchesRecord,
  ownPartsPath,
  presentFile,
  realFolder,
  recordedFile,
  recordedFiles,
  reopenRecords,
  sameFileState,
  settleClosedFiles,
  sharesFiles,
  storagePath,
  storedFile,
  unselectedRecords,
  writesFinishedFile,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";
import type { FileStats } from "./types";

const exactSourceLimit = 8 * 1024 * 1024;
const damagedData = new Set<unknown>(["FileLengthMismatch", "HardLinkUnsupported", "HashMismatch"]);
const closedFileKeptMs = 1500;
const openedDatesLimitMs = 10_000;

export function currentFiles(entry: Entry) {
  const recorded = recordedFiles(entry);
  const files = Effect.runSync(
    Effect.result(
      Effect.try(() =>
        entry.detail.files.flatMap((file): StoredFileIdentity[] => {
          const path = storagePath(entry.detail.savePath, file.path);
          const stored = path instanceof ElysiaStatus ? undefined : exactLstatSync(path);
          if (path instanceof ElysiaStatus || !stored?.isFile()) {
            return [];
          }
          const before = recorded.get(file.path);
          return [
            {
              complete: file.progress === 1,
              ...fileIdentity(stored),
              birthtimeMs: stored.birthtimeMs,
              mtimeMs: stored.mtimeMs,
              path: file.path,
              size: stored.size,
              verified: before?.verified === true && sameFileState(stored, before),
            },
          ];
        }),
      ),
    ),
  );
  return new Map((Result.isSuccess(files) ? files.success : []).map((file) => [file.path, file]));
}

async function readOpenedDates(savePath: string, files: Map<string, StoredFileIdentity>) {
  const unverified = [...files.values()].filter(({ complete, verified }) => complete && !verified);
  if (unverified.length === 0 || !(await onNetworkShare(savePath))) {
    return;
  }
  await Effect.runPromise(
    Effect.forEach(
      unverified,
      (file) =>
        Effect.map(
          Effect.promise(() => reopenedDate(join(savePath, file.path))),
          (mtimeMs) => files.set(file.path, { ...file, mtimeMs: mtimeMs ?? file.mtimeMs }),
        ),
      { concurrency: 4, discard: true },
    ).pipe(Effect.timeoutOption(openedDatesLimitMs)),
  );
}

function replacedOrMissing(recorded: StoredFileIdentity, stored: FinishedFile["stored"] | null) {
  return (
    !(stored && sameNumber(stored, recorded)) ||
    stored.size !== recorded.size ||
    stored.birthtimeMs > (recorded.birthtimeMs ?? 0)
  );
}

function beingPlaced({ placed, reselected }: Entry, torrent: Torrent, file: FileStats) {
  return torrent.selecting && (placed?.[file.index] === false || reselected?.has(file.path));
}

function forgetChanged(
  entry: Entry,
  found: FinishedFile[],
  identities: Map<string, StoredFileIdentity>,
) {
  const recorded = recordedFiles(entry);
  for (const { file, path, stored } of found) {
    const proven = identities.get(path)?.verified === true;
    if (!proven && changedFile(recorded.get(file.path), stored, path)) {
      identities.delete(path);
    }
  }
}

const changedFile = (
  recorded: StoredFileIdentity | undefined,
  stored: FinishedFile["stored"],
  path: string,
) => recorded?.complete === true && !matchesRecord(recorded, stored, path);

async function finishedFiles(entry: Entry, files: FileStats[]) {
  const { detail } = entry;
  const recorded = recordedFiles(entry);
  const finished: FinishedFile[] = [];
  for (const file of files) {
    const path = storagePath(detail.savePath, file.path);
    // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
    const stored = path instanceof ElysiaStatus ? null : await storedFile(path);
    const before = recorded.get(file.path);
    if (stored && !(file.priority === "skip" && changedFile(before, stored, String(path)))) {
      if (writesFinishedFile(entry, file, before)) {
        await settleDate(String(path), stored);
      }
      finished.push({ file, path: String(path), stored });
    }
  }
  return finished;
}

async function verifiedFile(
  entry: Entry,
  torrent: Torrent,
  found: FinishedFile,
  { initial, recorded }: Partial<Record<"initial" | "recorded", StoredFileIdentity>>,
) {
  const { path } = found;
  const unchanged =
    torrent.received > 0 || torrent.moved
      ? recorded?.verified !== false &&
        (recorded?.complete
          ? recordedFile(recorded, path)
          : !(await changedSinceSeen(entry, found)))
      : recordedFile(initial, path);
  if (!unchanged || torrent.options.trusted) {
    return unchanged && initial?.verified === true;
  }
  return await flushedFile(path);
}

/** Reads exact-source metadata from an external HTTP host, bounded and checked against the hash. */
const fetchExactSource = Effect.fn("TorrentStart.fetchExactSource")(function* (
  connection: TorrentTransport,
  url: URL,
  infoHash: string,
) {
  const response = yield* Effect.tryPromise(() =>
    connection.fetch(url.href, { publicOnly: true, signal: AbortSignal.timeout(5000) }),
  );
  if (!(response.ok && response.body)) {
    yield* Effect.tryPromise(() => response.body?.cancel() ?? Promise.resolve());
    return yield* Effect.fail(new Error("The exact-source metadata request failed"));
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  yield* Effect.acquireUseRelease(
    Effect.sync(() => response.body?.getReader()),
    (reader) =>
      Effect.gen(function* () {
        if (!reader) {
          return;
        }
        let chunk = yield* Effect.tryPromise(() => reader.read());
        while (!chunk.done) {
          size += chunk.value.byteLength;
          if (size > exactSourceLimit) {
            return yield* Effect.fail(new Error("The exact-source metadata exceeds 8 MiB"));
          }
          chunks.push(chunk.value);
          chunk = yield* Effect.tryPromise(() => reader.read());
        }
      }),
    (reader) =>
      Effect.promise(async () => {
        await reader?.cancel();
      }),
  );
  const metadata = yield* Effect.tryPromise(() => parseMetainfo(Buffer.concat(chunks)));
  if (metadata.infoHash !== infoHash) {
    return yield* Effect.fail(new Error("The exact-source metadata has a different info hash"));
  }
  return metadata;
});

/** Native admission of a torrent and the event handlers that keep its entry current. */
export function torrentStart(
  ctx: EngineContext,
  parts: {
    paths: StoragePaths;
    persistence: TorrentPersistence;
    telemetry: EngineTelemetry;
    transfers: TorrentTransfers;
  },
) {
  const { options: engineOptions, state } = ctx;
  const { checkpoint, save } = parts.persistence;
  const { adoptPartsFile, storageReservations } = parts.paths;
  const { changed, queueTelemetry } = parts.telemetry;
  const { applyRuntimeOptions, blockStorage, markStorageIssue, recordOpened, selectFiles, serial } =
    parts.transfers;

  /** The native client when torrents may start, or null while networking or reuse blocks them. */
  function startableClient() {
    const { client } = state;
    if (
      state.reuseTransition?.phase === "verifying" ||
      !client ||
      state.networkError ||
      state.networkOperation
    ) {
      return null;
    }
    return client;
  }

  function ownsExistingFile(recorded: StoredFileIdentity | undefined, path: string) {
    // A missing file has no owner; other filesystem failures propagate to the metadata handler.
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      return true;
    }
    return recordedFile(recorded, path);
  }

  function storageCollision(entry: Entry, torrent: Torrent) {
    const reserved = storageReservations(new Set([entry]));
    if (reserved instanceof ElysiaStatus) {
      return reserved;
    }
    const recorded = recordedFiles(entry);
    for (const file of torrent.files) {
      const key = reserved.key(entry.detail.savePath, file.path);
      if (key instanceof ElysiaStatus) {
        return key;
      }
      const owner = reserved.get(key);
      if (owner) {
        return `The file ${canonicalPath(file.path)} is already used by another torrent: ${torrentLabel(owner.detail)}. Remove one of the two torrents and keep its files, then resume the other one.`;
      }
      const path = storagePath(entry.detail.savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      if (entry.storageClaimed && !entry.validateRetained) {
        continue;
      }
      if (!ownsExistingFile(recorded.get(canonicalPath(file.path)), path)) {
        return `A file already exists at ${canonicalPath(file.path)}. Choose another folder.`;
      }
    }
  }

  /** Completes magnet metadata from up to three exact-source hints, in their advertised order. */
  async function exactSourceMetadata(parsed: Metainfo) {
    const connection = state.transport;
    if (parsed.infoBuffer || !parsed.xs || !connection) {
      return parsed;
    }
    const hints = Array.isArray(parsed.xs) ? parsed.xs : [parsed.xs];
    for (const hint of hints.slice(0, 3)) {
      const url = typeof hint === "string" ? URL.parse(hint) : null;
      if (!(url && ["http:", "https:"].includes(url.protocol))) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Metadata hints are tried in their advertised order.
      const fetched = await Effect.runPromise(
        Effect.result(fetchExactSource(connection, url, parsed.infoHash)),
      );
      if (Result.isSuccess(fetched)) {
        return {
          ...fetched.success,
          announce: [...new Set([...parsed.announce, ...fetched.success.announce])],
          peerAddresses: parsed.peerAddresses,
          urlList: [...new Set([...(parsed.urlList ?? []), ...(fetched.success.urlList ?? [])])],
        };
      }
      logOperation("warn", {
        component: "torrent-network",
        dataDir: engineOptions.dataDir,
        error: fetched.failure,
        operation: "exact-source",
      });
    }
    return parsed;
  }

  function detach(entry: Entry, torrent: Torrent) {
    entry.torrent = null;
    entry.unwatch?.();
    torrent.destroy({ destroyStore: false });
  }

  /** Validates storage ownership and keeps file priorities before admitting metadata. */
  function admitMetadata(entry: Entry, torrent: Torrent) {
    const { detail } = entry;
    entry.metadata = Buffer.from(torrent.torrentFile).toString("base64");
    // Admission runs before the native engine verifies or writes its filesystem storage.
    const checked = Effect.runSync(
      Effect.result(
        Effect.try({ catch: (cause) => cause, try: () => storageCollision(entry, torrent) }),
      ),
    );
    if (Result.isFailure(checked) || checked.success instanceof ElysiaStatus) {
      const cause = Result.isFailure(checked) ? checked.failure : checked.success;
      detail.error = cause instanceof Error ? cause.message : "Invalid file path";
      if (cause instanceof ElysiaStatus) {
        detail.error = cause.response.detail;
      }
      detach(entry, torrent);
      save(entry);
      return;
    }
    const collision = torrent.repeatedPadding ? repeatedPaddingMessage : checked.success;
    detail.length = torrent.length;
    // Reserve the metadata paths before another torrent becomes ready.
    const savedFiles = new Map(detail.files.map((file) => [canonicalPath(file.path), file]));
    detail.files = torrent.files.map((file, index) => ({
      downloaded: savedFiles.get(canonicalPath(file.path))?.downloaded ?? 0,
      index,
      length: file.length,
      name: file.name,
      path: canonicalPath(file.path),
      priority: savedFiles.get(canonicalPath(file.path))?.priority ?? "normal",
      progress: savedFiles.get(canonicalPath(file.path))?.progress ?? 0,
    }));
    const established = entry.storageClaimed && !entry.validateRetained && savedFiles.size > 0;
    entry.storageClaimed = established || !collision;
    entry.validateRetained = false;
    if (collision) {
      detail.error = collision;
      detach(entry, torrent);
    } else {
      torrent.configure({
        priorities: detail.files.map((file) => ({ high: 7, normal: 4, skip: 0 })[file.priority]),
      });
    }
    save(entry);
  }

  function reportDamage(entry: Entry) {
    const { detail } = entry;
    const selected = detail.files.filter((file) => file.priority !== "skip");
    const unfinished = selected.filter((file) => file.progress !== 1);
    const issue = damagedIssue(detail, unfinished.length ? unfinished : selected);
    if (unfinished.length) {
      detail.storageIssue = issue;
      detail.error = issue.message;
      save(entry);
    } else {
      markStorageIssue(entry, issue);
    }
  }

  function failTorrent(entry: Entry, torrent: Torrent, error: Error | string) {
    if (entry.torrent !== torrent) {
      return;
    }
    const { detail } = entry;
    detail.error =
      engineCode(error) === "WouldBlock" ? filesInUseMessage(detail.savePath) : String(error);
    const log = createLogger({
      component: "torrent-engine",
      context: { savePath: detail.savePath, torrentId: detail.id },
      dataDir: engineOptions.dataDir,
      error,
      operation: "torrent",
    });
    log.setLevel("error");
    log.emit();
    if (entry.torrent?.ready) {
      recordOpened(entry, true);
    }
    entry.torrent = null;
    entry.unwatch?.();
    if (entry.readOnly && damagedData.has(engineCode(error))) {
      if (engineCode(error) === "HardLinkUnsupported") {
        refreshFiles(entry, torrent);
      }
      reportDamage(entry);
      return;
    }
    const issue = storageFailure(
      error,
      detail.files.map((file) => file.path),
      {
        dataDir: engineOptions.dataDir,
        expected: entry.storageRoot,
        savePath: detail.savePath,
        torrentId: detail.id,
      },
    );
    if (issue.kind !== "io-error" || (error instanceof Error && "code" in error)) {
      markStorageIssue(entry, issue);
    } else {
      save(entry);
    }
  }

  function readyTorrent(
    entry: Entry,
    torrent: Torrent,
    checking: boolean,
    expected: Map<string, number>,
  ) {
    entry.metadata = Buffer.from(torrent.torrentFile).toString("base64");
    buildDetail(entry);
    if (!checking) {
      const invalid = entry.detail.files.filter(
        (file) =>
          file.priority !== "skip" && (file.downloaded ?? 0) < (expected.get(file.path) ?? 0),
      );
      if (invalid.length) {
        torrent.pause();
        const block = async () => {
          // The native event has no awaiting caller to observe this operation.
          const blocked = await Effect.runPromise(
            Effect.result(
              Effect.tryPromise({
                catch: (error) => error,
                try: () =>
                  serial(entry, async () => {
                    await blockStorage(entry, {
                      detectedAt: Date.now(),
                      kind: "modified-files",
                      message: torrent.held
                        ? "A finished file was changed after its download. To keep your version, move it to another folder first. Then use Repair download."
                        : "Previously downloaded pieces are missing or invalid. Repair the download to continue.",
                      paths: invalid.map((file) => file.path),
                    });
                    if (torrent.held) {
                      entry.provenBytes = entry.detail.files.map(
                        ({ path }) => expected.get(path) ?? 0,
                      );
                    }
                  }),
              }),
            ),
          );
          if (Result.isFailure(blocked)) {
            const log = createLogger({
              component: "storage",
              error: blocked.failure,
              operation: "block",
            });
            log.setLevel("error");
            log.emit();
          }
        };
        void block();
        return;
      }
      entry.storageFiles = entry.storageFiles.map(({ verified, ...file }) =>
        verified ? { ...file, verified } : file,
      );
      selectFiles(entry);
      if (torrent.held) {
        torrent.release();
      }
    }
    if (!checking) {
      claimFiles(
        entry,
        ({ index, priority }) => priority !== "skip" && torrent.placed?.[index] !== false,
      );
    }
    applyRuntimeOptions(entry);
    save(entry);
  }

  async function settledFiles(
    entry: Entry,
    torrent: Torrent,
    { finished, initial }: { finished: FinishedFile[]; initial: Map<string, StoredFileIdentity> },
  ) {
    const recorded = recordedFiles(entry);
    const settled = new Map<string, StoredFileIdentity>();
    const checked: (FinishedFile & { verified: boolean })[] = [];
    for (const found of finished) {
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const verified = await verifiedFile(entry, torrent, found, {
        initial: initial.get(found.file.path),
        recorded: recorded.get(found.file.path),
      });
      checked.push({ ...found, verified });
    }
    const late =
      checked.length > 0 && torrent.received > 0 && (await onNetworkShare(entry.detail.savePath));
    const until = Date.now() + closedFileKeptMs;
    while (late && entry.torrent === torrent && !state.closed && Date.now() < until) {
      // biome-ignore lint/performance/noAwaitInLoops: A Pause or a quit ends this wait at once.
      await Bun.sleep(100);
    }
    for (const { verified, ...found } of checked) {
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const reopened = late && verified ? await reopenedDate(found.path) : null;
      const redated = entry.torrent === torrent ? reopened : null;
      const moved = redated !== null && redated !== found.stored.mtimeMs;
      settled.set(found.path, finishedIdentity(found, { redated, verified: verified && !moved }));
    }
    return settled;
  }

  async function recordSettled(
    entry: Entry,
    settled: Map<string, StoredFileIdentity>,
    observedAt: number,
  ) {
    const { detail, torrent } = entry;
    const identities = recordedFiles(entry);
    const starting = torrent?.ready === false;
    for (const file of detail.files.filter(({ progress }) => progress === 1)) {
      const path = storagePath(detail.savePath, file.path);
      const identity = path instanceof ElysiaStatus ? undefined : settled.get(path);
      const ticked = file.priority !== "skip" && torrent && beingPlaced(entry, torrent, file);
      if (!identity || ticked) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const stored = await presentFile(String(path));
      const keptInPlace = (entry.reselected?.get(file.path) ?? 0) < observedAt;
      const unchecked = starting && identities.get(file.path)?.complete === false;
      if (
        (keptInPlace && replacedOrMissing(identity, stored)) ||
        (!unchecked && stored && sameFileState(stored, identity))
      ) {
        identities.set(file.path, identity);
      }
    }
    entry.storageFiles = [...identities.values()];
    forgetSeen(entry);
    entry.datedAt = Date.now();
  }

  async function recordFinished(entry: Entry) {
    const { finished } = entry;
    const [observed] = await Promise.allSettled([finished?.files]);
    if (finished && observed.status === "fulfilled" && observed.value) {
      const identities = observed.value.map(
        (found) => [found.path, finishedIdentity(found, { verified: false })] as const,
      );
      await recordSettled(entry, new Map(identities), finished.at);
    }
  }

  async function checkEnded(entry: Entry) {
    while (entry.verifying && !entry.verifying.signal.aborted && !state.closed) {
      // biome-ignore lint/performance/noAwaitInLoops: The check refuses other work until it ends.
      await Bun.sleep(100);
    }
  }

  function recordIdentities(
    entry: Entry,
    torrent: Torrent,
    { initial, missingOnly }: { initial: Map<string, StoredFileIdentity>; missingOnly: boolean },
  ) {
    const { detail, recording } = entry;
    const recorded = recordedFiles(entry);
    const files = detail.files.filter(
      (file) =>
        file.progress === 1 &&
        (recorded.has(file.path)
          ? !missingOnly
          : !(
              beingPlaced(entry, torrent, file) ||
              (file.priority === "skip" && foreignFile(entry, file, recorded))
            )),
    );
    if (missingOnly && files.length === 0) {
      return;
    }
    const finished = { at: Date.now(), files: finishedFiles(entry, files) };
    entry.finished = finished;
    const record = async () => {
      using ended = new DisposableStack();
      ended.defer(() => {
        if (entry.recording === current) {
          entry.finished = undefined;
          entry.recording = undefined;
          entry.recordingAt = undefined;
          if (entry.awaitingVerification) {
            changed("state");
          }
        }
      });
      await Promise.allSettled([finished.files, recording, entry.flushing]);
      // Observe filesystem and persistence failures at the native event boundary.
      const settled = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({
            catch: (error) => error,
            try: async () => {
              const known = new Set(missingOnly ? recordedFiles(entry).keys() : []);
              const found = await finished.files;
              const identities = await settledFiles(entry, torrent, {
                finished: found.filter(({ file }) => !known.has(file.path)),
                initial,
              });
              await checkEnded(entry);
              return await serial(entry, async () => {
                if (missingOnly && entry.torrent !== torrent) {
                  return;
                }
                if (torrent.received === 0) {
                  forgetChanged(entry, found, identities);
                }
                await recordSettled(entry, identities, finished.at);
              });
            },
          }),
        ),
      );
      const dropped = Result.isFailure(settled) ? settled.failure : settled.success;
      if (dropped !== undefined && !state.closed && state.entries.get(detail.id) === entry) {
        const log = createLogger({
          component: "storage",
          context: { savePath: detail.savePath, torrentId: detail.id },
          dataDir: engineOptions.dataDir,
          error: dropped,
          operation: "completed-file-identity",
        });
        log.setLevel("error");
        log.emit();
      }
    };
    const current = record();
    entry.recording = current;
    entry.recordingAt ??= finished.at;
  }

  function completeTorrent(
    entry: Entry,
    torrent: Torrent,
    initial: Map<string, StoredFileIdentity>,
  ) {
    const { detail } = entry;
    detail.completedAt ??= Date.now();
    buildDetail(entry);
    if (entry.completion === "pending" && detail.files.some((file) => file.priority !== "skip")) {
      entry.completion = detail.received > 0 ? "reached" : "announced";
    }
    applyRuntimeOptions(entry);
    save(entry);
    // Record completed file identities independently of periodic storage validation.
    recordIdentities(entry, torrent, { initial, missingOnly: false });
  }

  function lookAtCompleted(entry: Entry, torrent: Torrent, indexes: number[]) {
    const recorded = recordedFiles(entry);
    const files = indexes.flatMap((index) => {
      const file = entry.detail.files[index];
      const placing =
        file && (entry.placed?.[index] === false || beingPlaced(entry, torrent, file));
      return file && !placing && !recorded.get(file.path)?.complete
        ? [{ ...file, progress: 1 }]
        : [];
    });
    const looked = Effect.runPromise(
      Effect.map(
        Effect.forEach(files, (file) =>
          Effect.orElseSucceed(
            Effect.tryPromise(() => finishedFiles(entry, [file])),
            () => [],
          ),
        ),
        (found) => new Map(found.flat().map((each) => [each.file.path, each])),
      ),
    );
    for (const { path } of files) {
      entry.seen?.set(path, looked);
    }
  }

  function watchTorrent(
    entry: Entry,
    torrent: Torrent,
    checking: boolean,
    before: { expected: Map<string, number>; files: Map<string, StoredFileIdentity> },
  ) {
    const { detail } = entry;
    torrent.on("close", () => {
      if (entry.torrent === torrent) {
        buildDetail(entry);
        entry.unwatch?.();
        entry.torrent = null;
        save(entry);
      }
    });
    torrent.on("metadata", () => admitMetadata(entry, torrent));
    torrent.on("download", (bytes) => {
      const first = detail.received === 0;
      state.dirtyEntries.add(entry);
      state.trafficDirty = true;
      detail.received += bytes;
      state.received += bytes;
      detail.lastTransferAt = Date.now();
      if (first) {
        checkpoint();
      }
      queueTelemetry();
    });
    torrent.on("upload", (bytes) => {
      state.dirtyEntries.add(entry);
      state.trafficDirty = true;
      detail.uploaded += bytes;
      detail.payloadUploaded += bytes;
      detail.seedIdleSeconds = 0;
      state.uploaded += bytes;
      detail.lastTransferAt = Date.now();
      queueTelemetry();
    });
    torrent.on("verified", () => {
      state.dirtyEntries.add(entry);
      queueTelemetry();
    });
    torrent.on("completed", (indexes: number[]) => lookAtCompleted(entry, torrent, indexes));
    torrent.on("error", (error) => failTorrent(entry, torrent, error));
    torrent.on("ready", () => readyTorrent(entry, torrent, checking, before.expected));
    torrent.on("done", () => completeTorrent(entry, torrent, before.files));
    torrent.on("selected", () => {
      const redated = settleClosedFiles(entry);
      entry.placed = torrent.placed;
      buildDetail(entry);
      recordOpened(entry);
      recordIdentities(entry, torrent, { initial: before.files, missingOnly: true });
      state.dirtyEntries.add(entry);
      if (redated) {
        save(entry);
      }
    });
    entry.unwatch = watchTrackers(torrent, detail.trackers);
  }

  /** Adds the entry to the native client; storage inspection happens before this call. */
  async function attachTorrent(
    entry: Entry,
    client: NativeClient,
    {
      checking,
      files = currentFiles(entry),
      inTurn,
    }: { checking: boolean; files?: Map<string, StoredFileIdentity>; inTurn: boolean },
  ) {
    // Hard links mark shared data, which the native store must never write.
    const sharing = Effect.runSync(Effect.result(Effect.try(() => sharesFiles(entry))));
    if (Result.isSuccess(sharing) && sharing.success) {
      entry.readOnly = true;
    }
    const parsed = await exactSourceMetadata(
      await parseMetainfo(entry.metadata ? Buffer.from(entry.metadata, "base64") : entry.source),
    );
    parsed.peerAddresses = (await parseMetainfo(entry.source)).peerAddresses;
    parsed.announce = entry.detail.trackers.map((tracker) => tracker.url);
    // The expected bytes are read before the native client can report progress.
    const kept = new Set(
      unselectedRecords(entry).flatMap(({ file, record }) => {
        const stored = files.get(file.path);
        const path = join(entry.detail.savePath, file.path);
        return stored && matchesRecord(record, stored, path) ? [file.path] : [];
      }),
    );
    const shared = bytesSharedWithLost(entry, parsed, kept);
    const expected = new Map(
      entry.detail.files.map(({ downloaded, path }, index) => [
        path,
        (downloaded ?? 0) - (shared[index] ?? 0),
      ]),
    );
    entry.detail.error = entry.detail.storageIssue?.message ?? null;
    entry.oldPartsFile = await adoptPartsFile(entry);
    const inParts =
      (entry.placed?.includes(false) ||
        entry.detail.files.some((file) => file.priority === "skip")) &&
      (await ownPartsPath(entry, realFolder(entry))) !== null;
    entry.placed = entry.placed?.map(
      (placed, index) => placed || !(inParts || entry.detail.files[index]?.priority === "skip"),
    );
    const recorded = recordedFiles(entry);
    const complete =
      entry.detail.files.length > 0 &&
      entry.detail.files.every(
        (file) =>
          file.progress === 1 &&
          (file.priority !== "skip" ||
            hasPadding(parsed, file.index) ||
            (kept.has(file.path) && recorded.get(file.path)?.verified !== false)),
      ) &&
      !inParts;
    const trusted =
      complete &&
      !checking &&
      entry.detail.files.every(
        ({ index, path }) => files.get(path)?.verified === true || hasPadding(parsed, index),
      );
    if (!checking) {
      reopenRecords(entry, ({ index }) => (shared[index] ?? 0) > 0);
    }
    if (!trusted) {
      await readOpenedDates(entry.detail.savePath, files);
    }
    const padded = entry.detail.files.some(({ index }) => hasPadding(parsed, index));
    const everySelected = entry.detail.files.every(
      ({ index, priority }) => priority !== "skip" || hasPadding(parsed, index),
    );
    const asSeed = checking && complete && (padded || entry.imported?.checked === false);
    const records = recordedFiles(entry);
    const held =
      !(checking || complete || entry.readOnly) &&
      entry.detail.files.some(
        ({ path, priority, progress }) =>
          priority !== "skip" && progress === 1 && records.get(path)?.verified === false,
      );
    const added = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          try: () =>
            client.add(parsed, {
              complete,
              filePaths: entry.filePaths,
              held,
              inTurn,
              oldPartsFile: entry.oldPartsFile,
              path: realFolder(entry),
              paused: checking || entry.paused,
              placed: entry.placed,
              priorities: entry.detail.files.map((file) => file.priority),
              readOnly: asSeed || (entry.readOnly === true && everySelected),
              strategy: entry.detail.strategy,
              trusted,
              verify: checking,
            }),
        }),
      ),
    );
    if (Result.isFailure(added)) {
      entry.detail.error = `The torrent engine could not start this torrent: ${added.failure.message}`;
      logOperation("error", {
        component: "torrent-engine",
        context: { savePath: entry.detail.savePath, torrentId: entry.detail.id },
        dataDir: engineOptions.dataDir,
        error: added.failure,
        operation: "start",
      });
      save(entry);
      return;
    }
    const torrent = added.success;
    entry.torrent = torrent;
    entry.seen = new Map();
    entry.datedAt = Date.now();
    applyRuntimeOptions(entry);
    watchTorrent(entry, torrent, checking, { expected, files });
  }

  return { attachTorrent, recordFinished, startableClient };
}

export type TorrentStart = ReturnType<typeof torrentStart>;
