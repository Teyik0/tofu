import { lstatSync } from "node:fs";

import { Effect, Result } from "effect";
import { ElysiaStatus } from "elysia";
import { createLogger } from "evlog";

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import { buildDetail, canonicalPath } from "./entries";
import { exactLstatSync, fileIdentity } from "./file-identity";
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
  storageFailure,
} from "./storage";
import type { StoragePaths } from "./storage-paths";
import {
  claimFiles,
  ownPartsPath,
  realFolder,
  recordedFile,
  recordedFiles,
  storagePath,
  storedFile,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";

const exactSourceLimit = 8 * 1024 * 1024;
const damagedData = new Set<unknown>(["FileLengthMismatch", "HashMismatch"]);

function currentFiles(entry: Entry) {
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
              mtimeMs: stored.mtimeMs,
              path: file.path,
              size: stored.size,
              verified: before?.verified === true && recordedFile(before, path),
            },
          ];
        }),
      ),
    ),
  );
  return new Map((Result.isSuccess(files) ? files.success : []).map((file) => [file.path, file]));
}

async function verifiedFile(
  torrent: Torrent,
  path: string,
  { initial, recorded }: Partial<Record<"initial" | "recorded", StoredFileIdentity>>,
) {
  const unchanged =
    torrent.received > 0 || torrent.moved
      ? !recorded?.complete || recordedFile(recorded, path)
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
  const { queueTelemetry } = parts.telemetry;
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
                  serial(entry, () =>
                    blockStorage(entry, {
                      detectedAt: Date.now(),
                      kind: "modified-files",
                      message:
                        "Previously downloaded pieces are missing or invalid. Repair the download to continue.",
                      paths: invalid.map((file) => file.path),
                    }),
                  ),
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
      selectFiles(entry);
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

  /** Records completed file identities within the torrent's operation queue. */
  async function recordFileIdentities(
    entry: Entry,
    torrent: Torrent,
    { initial, missingOnly }: { initial: Map<string, StoredFileIdentity>; missingOnly: boolean },
  ) {
    const { detail } = entry;
    const identities = new Map(entry.storageFiles.map((file) => [file.path, file]));
    for (const file of detail.files) {
      const beingWritten = torrent.selecting && !identities.has(file.path);
      if (file.progress !== 1 || beingWritten || (missingOnly && identities.has(file.path))) {
        continue;
      }
      const path = storagePath(detail.savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const stored = await storedFile(path);
      if (stored) {
        const verified = await verifiedFile(torrent, path, {
          initial: initial.get(file.path),
          recorded: identities.get(file.path),
        });
        identities.set(file.path, {
          complete: true,
          ...fileIdentity(stored),
          mtimeMs: stored.mtimeMs,
          path: file.path,
          size: stored.size,
          ...(verified ? { verified } : {}),
        });
      }
    }
    entry.storageFiles = [...identities.values()];
  }

  async function recordIdentities(
    entry: Entry,
    torrent: Torrent,
    files: { initial: Map<string, StoredFileIdentity>; missingOnly: boolean },
  ) {
    const { detail } = entry;
    // Observe filesystem and persistence failures at the native event boundary.
    const recorded = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (error) => error,
          try: () =>
            serial(entry, () => {
              const replaced = files.missingOnly && entry.torrent !== torrent;
              return replaced ? undefined : recordFileIdentities(entry, torrent, files);
            }),
        }),
      ),
    );
    if (Result.isFailure(recorded)) {
      const log = createLogger({
        component: "storage",
        context: { savePath: detail.savePath, torrentId: detail.id },
        dataDir: engineOptions.dataDir,
        error: recorded.failure,
        operation: "completed-file-identity",
      });
      log.setLevel("error");
      log.emit();
    }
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
    void recordIdentities(entry, torrent, { initial, missingOnly: false });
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
    torrent.on("error", (error) => failTorrent(entry, torrent, error));
    torrent.on("ready", () => readyTorrent(entry, torrent, checking, before.expected));
    torrent.on("done", () => completeTorrent(entry, torrent, before.files));
    torrent.on("selected", () => {
      entry.placed = torrent.placed;
      buildDetail(entry);
      recordOpened(entry);
      void recordIdentities(entry, torrent, { initial: before.files, missingOnly: true });
    });
    entry.unwatch = watchTrackers(torrent, detail.trackers);
  }

  /** Adds the entry to the native client; storage inspection happens before this call. */
  async function attachTorrent(
    entry: Entry,
    client: NativeClient,
    { checking, inTurn }: { checking: boolean; inTurn: boolean },
  ) {
    // Hard links mark shared data, which the native store must never write.
    const sharing = Effect.runSync(
      Effect.result(
        Effect.try(() =>
          entry.detail.files.some((file) => {
            const path = storagePath(entry.detail.savePath, file.path);
            return !(path instanceof ElysiaStatus) && lstatSync(path).nlink > 1;
          }),
        ),
      ),
    );
    if (Result.isSuccess(sharing) && sharing.success) {
      entry.readOnly = true;
    }
    const parsed = await exactSourceMetadata(
      await parseMetainfo(entry.metadata ? Buffer.from(entry.metadata, "base64") : entry.source),
    );
    parsed.peerAddresses = (await parseMetainfo(entry.source)).peerAddresses;
    parsed.announce = entry.detail.trackers.map((tracker) => tracker.url);
    // The expected bytes are read before the native client can report progress.
    const expected = new Map(entry.detail.files.map((file) => [file.path, file.downloaded ?? 0]));
    entry.detail.error = entry.detail.storageIssue?.message ?? null;
    entry.oldPartsFile = await adoptPartsFile(entry);
    const inParts =
      (entry.placed?.includes(false) ||
        entry.detail.files.some((file) => file.priority === "skip")) &&
      (await ownPartsPath(entry, realFolder(entry))) !== null;
    entry.placed = entry.placed?.map(
      (placed, index) => placed || !(inParts || entry.detail.files[index]?.priority === "skip"),
    );
    const files = currentFiles(entry);
    const complete =
      entry.detail.files.length > 0 &&
      entry.detail.files.every((file) => file.progress === 1) &&
      !inParts;
    const trusted =
      complete &&
      !checking &&
      entry.detail.files.every(
        ({ index, path }) => files.get(path)?.verified === true || hasPadding(parsed, index),
      );
    const padded = entry.detail.files.some(({ index }) => hasPadding(parsed, index));
    const asSeed = checking && complete && (padded || entry.imported?.checked === false);
    const added = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          try: () =>
            client.add(parsed, {
              complete,
              filePaths: entry.filePaths,
              inTurn,
              oldPartsFile: entry.oldPartsFile,
              path: realFolder(entry),
              paused: checking || entry.paused,
              placed: entry.placed,
              priorities: entry.detail.files.map((file) => file.priority),
              readOnly: entry.readOnly === true || asSeed,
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
    applyRuntimeOptions(entry);
    watchTorrent(entry, torrent, checking, { expected, files });
  }

  return { attachTorrent, startableClient };
}

export type TorrentStart = ReturnType<typeof torrentStart>;
