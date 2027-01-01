import { existsSync, lstatSync, renameSync } from "node:fs";
import { join } from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus } from "elysia";
import { createLogger } from "evlog";

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry, FinishedFile } from "./entries";
import { buildDetail, canonicalPath } from "./entries";
import { exactLstatSync, fileIdentity, sameNumber } from "./file-identity";
import type { Metainfo } from "./metainfo";
import { parseMetainfo } from "./metainfo";
import type { NativeClient, NativeTorrent as Torrent } from "./native";
import type { TorrentTransport } from "./network";
import type { TorrentPersistence } from "./persistence";
import { localName } from "./projection";
import { watchTrackers } from "./stats";
import type { StoredFileIdentity } from "./storage";
import { flushedFile, onNetworkShare, reopenedDate, settleDate, storageFailure } from "./storage";
import type { StoragePaths } from "./storage-paths";
import {
  ownsPartsFile,
  recordedFile,
  recordedFiles,
  storagePath,
  storedFile,
  writesFinishedFile,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";

const exactSourceLimit = 8 * 1024 * 1024;
const closedFileKeptMs = 1500;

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
              birthtimeMs: stored.birthtimeMs,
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

function replacedOrMissing(recorded: StoredFileIdentity, path: string) {
  const stored = exactLstatSync(path);
  return (
    !(stored && sameNumber(stored, recorded)) ||
    stored.size !== recorded.size ||
    stored.birthtimeMs > (recorded.birthtimeMs ?? 0)
  );
}

function finishedIdentity(
  { file, stored }: FinishedFile,
  { redated, verified }: { redated?: number | null; verified: boolean },
): StoredFileIdentity {
  return {
    complete: true,
    ...fileIdentity(stored),
    birthtimeMs: stored.birthtimeMs,
    mtimeMs: redated ?? stored.mtimeMs,
    path: file.path,
    size: stored.size,
    verified,
  };
}

async function verifiedFile(
  torrent: Torrent,
  path: string,
  { initial, recorded }: Partial<Record<"initial" | "recorded", StoredFileIdentity>>,
) {
  const unchanged =
    torrent.received > 0
      ? recorded?.verified !== false && (!recorded?.complete || recordedFile(recorded, path))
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
  const { save } = parts.persistence;
  const { storageKey, storageReservations } = parts.paths;
  const { queueTelemetry } = parts.telemetry;
  const { applyRuntimeOptions, blockStorage, markStorageIssue, selectFiles, serial } =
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
      const key = storageKey(entry.detail.savePath, file.path);
      if (key instanceof ElysiaStatus) {
        return key;
      }
      const owner = reserved.get(key);
      if (owner) {
        const { files, id, name } = owner.detail;
        return `The file ${canonicalPath(file.path)} is already used by another torrent: ${localName(files, name)} (${id.slice(0, 8)}). Remove one of the two torrents and keep its files, then resume the other one.`;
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
    const collision = checked.success;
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
    detail.error = String(error);
    const log = createLogger({
      component: "torrent-engine",
      context: { savePath: detail.savePath, torrentId: detail.id },
      dataDir: engineOptions.dataDir,
      error,
      operation: "torrent",
    });
    log.setLevel("error");
    log.emit();
    entry.torrent = null;
    entry.unwatch?.();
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
    applyRuntimeOptions(entry);
    save(entry);
  }

  async function finishedFiles(entry: Entry) {
    const { detail } = entry;
    const recorded = recordedFiles(entry);
    const finished: FinishedFile[] = [];
    for (const file of detail.files.filter(({ progress }) => progress === 1)) {
      const path = storagePath(detail.savePath, file.path);
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const stored = path instanceof ElysiaStatus ? null : await storedFile(path);
      if (stored) {
        if (writesFinishedFile(entry, file, recorded.get(file.path))) {
          await settleDate(String(path), stored);
        }
        finished.push({ file, path: String(path), stored });
      }
    }
    return finished;
  }

  async function settledFiles(
    entry: Entry,
    torrent: Torrent,
    {
      finished,
      initial,
    }: {
      finished: FinishedFile[];
      initial: Map<string, StoredFileIdentity>;
    },
  ) {
    const recorded = recordedFiles(entry);
    const settled = new Map<string, StoredFileIdentity>();
    const checked: (FinishedFile & { verified: boolean })[] = [];
    for (const found of finished) {
      // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
      const verified = await verifiedFile(torrent, found.path, {
        initial: initial.get(found.file.path),
        recorded: recorded.get(found.file.path),
      });
      checked.push({ ...found, verified });
    }
    const late = torrent.received > 0 && (await onNetworkShare(entry.detail.savePath));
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

  function recordSettled(entry: Entry, settled: Map<string, StoredFileIdentity>) {
    const { detail } = entry;
    const identities = recordedFiles(entry);
    for (const file of detail.files.filter(({ progress }) => progress === 1)) {
      const path = storagePath(detail.savePath, file.path);
      const identity = path instanceof ElysiaStatus ? undefined : settled.get(path);
      if (
        identity &&
        (replacedOrMissing(identity, String(path)) || recordedFile(identity, String(path)))
      ) {
        identities.set(file.path, identity);
      }
    }
    entry.storageFiles = [...identities.values()];
    entry.datedAt = Date.now();
  }

  async function recordFinished(entry: Entry) {
    const [finished] = await Promise.allSettled([entry.finished]);
    if (finished.status === "fulfilled" && finished.value) {
      const identities = finished.value.map(
        (found) => [found.path, finishedIdentity(found, { verified: false })] as const,
      );
      recordSettled(entry, new Map(identities));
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
    applyRuntimeOptions(entry);
    save(entry);
    const { recording } = entry;
    // Record completed file identities independently of periodic storage validation.
    const recordIdentity = async () => {
      using finished = new DisposableStack();
      finished.defer(() => {
        if (entry.recording === current) {
          entry.finished = undefined;
          entry.recording = undefined;
        }
      });
      const observed = finishedFiles(entry);
      entry.finished = observed;
      await Promise.allSettled([observed, recording, entry.flushing]);
      // Observe filesystem and persistence failures at the native event boundary.
      const recorded = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({
            catch: (error) => error,
            try: async () => {
              const settled = await settledFiles(entry, torrent, {
                finished: await observed,
                initial,
              });
              return await serial(entry, () => recordSettled(entry, settled));
            },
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
    };
    const current = recordIdentity();
    entry.recording = current;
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
      state.dirtyEntries.add(entry);
      state.trafficDirty = true;
      detail.received += bytes;
      state.received += bytes;
      detail.lastTransferAt = Date.now();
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
    entry.unwatch = watchTrackers(torrent, detail.trackers);
  }

  async function keepsOldPartsFile({ detail }: Entry) {
    const [root, ...nested] = detail.files[0]?.path.split("/") ?? [];
    const folder = join(detail.savePath, root ?? "");
    const old = join(folder, ".zigtorrent.parts");
    const own = join(folder, `.zigtorrent-${detail.id}.parts`);
    if (nested.length === 0 || !existsSync(old) || existsSync(own)) {
      return false;
    }
    const renamed = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: async () => {
            if ((await ownsPartsFile(old, detail.id)) && !existsSync(own)) {
              renameSync(old, own);
            }
          },
        }),
      ),
    );
    if (Result.isFailure(renamed)) {
      logOperation("warn", {
        component: "storage",
        context: { path: old, torrentId: detail.id },
        dataDir: engineOptions.dataDir,
        error: renamed.failure,
        operation: "rename-parts-file",
      });
    }
    return Result.isFailure(renamed);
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
    const oldPartsFile = await keepsOldPartsFile(entry);
    const files = currentFiles(entry);
    const complete =
      entry.detail.files.length > 0 &&
      entry.detail.files.every(
        ({ path, priority, progress }) =>
          progress === 1 && (priority !== "skip" || files.has(path)),
      );
    const trusted =
      complete &&
      !checking &&
      entry.detail.files.every((file) => files.get(file.path)?.verified === true);
    const recorded = recordedFiles(entry);
    const held =
      !(checking || complete || entry.readOnly) &&
      entry.detail.files.some(
        ({ path, priority, progress }) =>
          priority !== "skip" && progress === 1 && recorded.get(path)?.verified === false,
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
              oldPartsFile,
              path: entry.detail.savePath,
              paused: checking || entry.paused,
              priorities: entry.detail.files.map((file) => file.priority),
              readOnly: entry.readOnly === true,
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
    entry.datedAt = Date.now();
    applyRuntimeOptions(entry);
    watchTorrent(entry, torrent, checking, { expected, files });
  }

  return { attachTorrent, recordFinished, startableClient };
}

export type TorrentStart = ReturnType<typeof torrentStart>;
