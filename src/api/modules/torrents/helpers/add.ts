import { existsSync, lstatSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";

import { eq } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import { toMagnetURI } from "parse-torrent";

import { operationReceipts } from "../../../../db/schema";
import type { Destination } from "../../destinations/model";
import type { AdoptedTorrent, EngineContext, Entry, TorrentAddOptions } from "./entries";
import { canonicalPath, trackerStats, trackerUrls } from "./entries";
import { exactLstatSync, exactStats, fileIdentity, sameIdentity } from "./file-identity";
import type { Metainfo } from "./metainfo";
import {
  hasPadding,
  hasRepeatedPadding,
  invalidMetainfo,
  parseMetainfo,
  repeatedPaddingMessage,
} from "./metainfo";
import type { TorrentMoves } from "./moves";
import type { NetworkSession } from "./network-session";
import type { TorrentPersistence } from "./persistence";
import { torrentLabel } from "./projection";
import type { TorrentQueue } from "./queue";
import { pruneRenameDirectories } from "./renames";
import { unsetSeedingRule } from "./settings-model";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import { storageRoot } from "./storage";
import type { StoragePaths, StorageReservations } from "./storage-paths";
import { missingPath, storagePath } from "./storage-paths";
import type { FilePriority, TorrentDetail } from "./types";

interface AddTarget {
  destination: Destination;
  finalPath: string | null;
  finalRoot: StorageIdentity | null;
  root: StorageIdentity;
  savePath: string;
}

interface AdoptionFile {
  complete: boolean;
  index: number;
  length: number;
  original: string;
  padding: boolean;
  path: string;
  priority: FilePriority;
}

const torrentUrl = /^https?:\/\//u;

/** The initial record of a torrent that has not started yet. */
function newDetail(
  parsed: Metainfo,
  { destination, finalPath, savePath }: AddTarget,
  queuePosition: number,
): TorrentDetail {
  const id = parsed.infoHash;
  return {
    activeSeconds: 0,
    addedAt: Date.now(),
    autoManaged: false,
    categoryId: null,
    comment: "",
    completedAt: null,
    createdBy: "",
    destinationId: destination.id,
    downloaded: 0,
    downloadLimit: -1,
    downloadSpeed: 0,
    error: null,
    eta: null,
    files: (parsed.files ?? []).map((file, index) => ({
      downloaded: 0,
      index,
      length: file.length,
      name: file.name,
      path: canonicalPath(file.path),
      priority: "normal",
      progress: 0,
    })),
    finalPath,
    firstLastPriority: false,
    forceStart: false,
    id,
    lastTransferAt: null,
    length: parsed.length ?? 0,
    magnet: toMagnetURI(parsed),
    moveError: null,
    name: parsed.name || id,
    payloadUploaded: 0,
    peerList: [],
    peers: 0,
    pieceLength: 0,
    pieceMap: [],
    pieces: 0,
    private: parsed.private ?? false,
    progress: 0,
    queuePosition,
    ratio: null,
    received: 0,
    savePath,
    seedIdleSeconds: 0,
    seeding: { ...unsetSeedingRule },
    seedLimitReached: null,
    seedSeconds: 0,
    seeds: 0,
    selected: { downloaded: 0, length: parsed.length ?? 0 },
    status: "metadata",
    storageIssue: null,
    strategy: "sequential",
    superSeeding: false,
    swarmPeers: null,
    swarmSeeds: null,
    tags: [],
    trackers: parsed.announce.map(trackerStats),
    uploaded: 0,
    uploadLimit: -1,
    uploadSpeed: 0,
    verifiedPieces: 0,
  };
}

/** Adding torrents from magnets, files and URLs, with idempotent operation keys. */
export function torrentAdd(
  ctx: EngineContext,
  parts: {
    moves: TorrentMoves;
    network: NetworkSession;
    paths: StoragePaths;
    persistence: TorrentPersistence;
    queue: TorrentQueue;
  },
) {
  const { db, settings: engineSettings, state } = ctx;
  const { prepareDestination } = parts.moves;
  const { fetchTorrentFile } = parts.network;
  const { storageReservations } = parts.paths;
  const { destinationForPath, plannedDestination, save } = parts.persistence;
  const { reconcileQueue } = parts.queue;

  function resolveDestination(options: { destinationId?: string; downloadPath?: string }) {
    const chosen = state.destinations.get(options.destinationId ?? "");
    if (options.destinationId && !chosen) {
      return problem(404, { detail: "Tab not found" });
    }
    const downloadPath =
      chosen?.downloadPath ?? (options.downloadPath || engineSettings.downloadPath);
    if (!isAbsolute(downloadPath)) {
      return problem(400, { detail: "The download folder must be an absolute path" });
    }
    const destination = chosen ?? plannedDestination(downloadPath);
    if (state.movingDestinations.size > 0) {
      return problem(409, { detail: "Wait for the move to finish before adding a torrent" });
    }
    return destination;
  }

  /** A completed or conflicting receipt for a keyed add, checked before any change. */
  function addReceipt(operationKey: string, id: string, fingerprint: string) {
    const receipt = db
      .select()
      .from(operationReceipts)
      .where(eq(operationReceipts.id, operationKey))
      .get();
    if (
      receipt &&
      (receipt.target !== id || JSON.parse(receipt.result ?? "{}").fingerprint !== fingerprint)
    ) {
      return problem(409, {
        detail: "This operation key was used for different torrent options",
      });
    }
    if (receipt?.status === "done") {
      return { id };
    }
    if (receipt?.status === "pending") {
      return problem(409, {
        detail: "This torrent operation is being reconciled. Try again shortly",
      });
    }
  }

  /** File identities retained when this torrent was removed from the same folder. */
  function retainedStorage(id: string, savePath: string) {
    const retainedKey = `retained:${id}:${new Bun.CryptoHasher("sha256").update(savePath).digest("hex")}`;
    const retainedRow = db
      .select()
      .from(operationReceipts)
      .where(eq(operationReceipts.id, retainedKey))
      .get();
    return retainedRow?.result
      ? (JSON.parse(retainedRow.result) as {
          files: StoredFileIdentity[];
          root: StorageIdentity | null;
        })
      : null;
  }

  /** Accepts an existing file only when it is claimed, or is the retained file it was before. */
  function admitExistingFile(
    entry: Entry,
    file: { length: number; path: string },
    path: string,
    options: TorrentAddOptions,
    retained: ReturnType<typeof retainedStorage>,
  ) {
    // A missing file is admitted; other inspection failures make the path unusable.
    const observed = Effect.runSync(
      Effect.result(
        Effect.try({
          catch: (cause) => cause,
          try: () => exactStats(lstatSync(path), () => lstatSync(path, { bigint: true })),
        }),
      ),
    );
    if (Result.isFailure(observed)) {
      if (!missingPath(observed.failure)) {
        return problem(400, { detail: "The torrent contains an unsafe or inaccessible file path" });
      }
      if (options.claimExisting) {
        return problem(409, {
          detail: "A source file disappeared before it could be verified",
        });
      }
      return;
    }
    const existing = observed.success;
    if (options.claimExisting && existing.isFile() && existing.size === file.length) {
      entry.storageFiles.push({
        complete: false,
        ...fileIdentity(existing),
        mtimeMs: existing.mtimeMs,
        path: canonicalPath(file.path),
        size: existing.size,
      });
      return;
    }
    const owned = retained?.files.find((item) => item.path === canonicalPath(file.path));
    if (
      owned &&
      sameIdentity(existing, owned) &&
      existing.size === owned.size &&
      existing.mtimeMs === owned.mtimeMs
    ) {
      return;
    }
    return problem(409, {
      detail:
        "A file already exists in this folder. Choose another thread or explicitly locate existing data on the host",
    });
  }

  /** The file's path inside the save path, refused when unsafe or claimed by another torrent. */
  function admittedPath(savePath: string, filePath: string, reserved: StorageReservations | null) {
    // An unreadable path component makes the torrent's file layout unusable here.
    const located = Effect.runSync(
      Effect.result(Effect.try(() => storagePath(savePath, filePath))),
    );
    if (Result.isFailure(located)) {
      return problem(400, { detail: "The torrent contains an unsafe or inaccessible file path" });
    }
    const path = located.success;
    if (path instanceof ElysiaStatus || !reserved) {
      return path;
    }
    const key = reserved.key(savePath, filePath);
    if (key instanceof ElysiaStatus) {
      return key;
    }
    const owner = reserved.get(key);
    if (owner) {
      return problem(409, {
        detail: `These files are already used by another torrent: ${torrentLabel(owner.detail)}`,
      });
    }
    return path;
  }

  /** Checks every torrent file path for safety, shared ownership and existing data. */
  function admitFiles(
    entry: Entry,
    parsed: Metainfo,
    savePath: string,
    options: TorrentAddOptions,
    retained: ReturnType<typeof retainedStorage>,
  ) {
    const reserved = entry.storageClaimed ? storageReservations(new Set()) : null;
    if (reserved instanceof ElysiaStatus) {
      return reserved;
    }
    for (const file of parsed.files ?? []) {
      const path = admittedPath(savePath, file.path, reserved);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      const admitted = admitExistingFile(entry, file, path, options, retained);
      if (admitted instanceof ElysiaStatus) {
        return admitted;
      }
    }
  }

  async function admitTarget(
    entry: Entry,
    parsed: Metainfo,
    options: TorrentAddOptions,
    retained: ReturnType<typeof retainedStorage>,
  ) {
    const { finalPath, savePath } = entry.detail;
    const admitted = admitFiles(entry, parsed, savePath, options, retained);
    if (finalPath === null) {
      return admitted;
    }
    const refused = admitted ?? admitFiles(entry, parsed, finalPath, options, null);
    if (refused) {
      await Effect.runPromise(pruneRenameDirectories([savePath]));
    }
    return refused;
  }

  async function decodeMetainfo(source: string | Uint8Array) {
    const decoded = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: () => parseMetainfo(source),
        }),
      ),
    );
    return Result.isFailure(decoded)
      ? invalidMetainfo(decoded.failure)
      : { parsed: decoded.success, source };
  }

  /** Resolves a torrent URL and decodes the torrent, rejecting invalid input. */
  async function decodeTorrent(input: string | Uint8Array, options: TorrentAddOptions) {
    let source = input;
    if (typeof source === "string" && torrentUrl.test(source)) {
      const downloaded = await fetchTorrentFile(source, undefined, options.publicOnly);
      if (downloaded instanceof ElysiaStatus) {
        return downloaded;
      }
      source = downloaded;
    }
    const decoded = await decodeMetainfo(source);
    if (decoded instanceof ElysiaStatus) {
      return decoded;
    }
    if (hasRepeatedPadding(decoded.parsed)) {
      return problem(422, { detail: repeatedPaddingMessage });
    }
    if (options.claimExisting && !decoded.parsed.info) {
      return problem(400, { detail: "Existing files require complete torrent metadata" });
    }
    return decoded;
  }

  async function incompleteFolder(
    id: string,
    { downloadPath, incompletePath }: Destination,
    options: TorrentAddOptions,
  ) {
    const folder = incompletePath ?? engineSettings.incompletePath;
    if (!folder || options.claimExisting || options.reuseRoot !== undefined) {
      return null;
    }
    const kept = retainedStorage(id, downloadPath)?.files ?? [];
    if (kept.some((file) => existsSync(join(downloadPath, file.path)))) {
      return null;
    }
    const path = join(folder, id);
    const created = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: async () => {
            await stat(folder);
            await mkdir(path, { recursive: true });
          },
        }),
      ),
    );
    if (Result.isFailure(created)) {
      return problem(409, {
        detail:
          "The folder for incomplete downloads is unavailable. Reconnect its drive or choose another folder in Settings.",
      });
    }
    return path;
  }

  async function storageTarget(
    id: string,
    destination: Destination,
    folder: string,
    options: TorrentAddOptions,
  ) {
    const folderRoot = await storageRoot(folder, null);
    const incomplete = options.currentPath ?? (await incompleteFolder(id, destination, options));
    if (incomplete instanceof ElysiaStatus) {
      return incomplete;
    }
    return incomplete === null
      ? { finalPath: null, finalRoot: null, root: folderRoot, savePath: folder }
      : {
          finalPath: folder,
          finalRoot: folderRoot,
          root: await storageRoot(incomplete, null),
          savePath: incomplete,
        };
  }

  /** Resolves the destination and prepares its folder, refusing a duplicate or a moving tab. */
  async function addTarget(id: string, options: TorrentAddOptions) {
    const destination = resolveDestination(options);
    if (destination instanceof ElysiaStatus) {
      return destination;
    }
    const folder = options.reuseRoot ?? destination.downloadPath;
    if (state.entries.has(id)) {
      return problem(409, { detail: "This torrent is already in your library" });
    }
    const prepared = await prepareDestination(folder);
    if (prepared instanceof ElysiaStatus) {
      return prepared;
    }
    const storage = await storageTarget(id, destination, folder, options);
    if (storage instanceof ElysiaStatus) {
      return storage;
    }
    if (state.entries.has(id)) {
      return problem(409, { detail: "This torrent is already in your library" });
    }
    const deleted = options.destinationId && !state.destinations.has(destination.id);
    if (deleted || state.movingDestinations.size > 0) {
      return problem(409, {
        detail: "The destination changed while adding the torrent. Try again.",
      });
    }
    return { destination, ...storage } satisfies AddTarget;
  }

  /** The new entry, owning retained or claimed files of the same folder. */
  function newEntry(
    decoded: { parsed: Metainfo; source: string | Uint8Array },
    target: AddTarget,
    options: TorrentAddOptions,
    retained: ReturnType<typeof retainedStorage>,
  ): Entry {
    const { parsed, source } = decoded;
    const { root } = target;
    const detail = newDetail(
      parsed,
      target,
      Math.max(-1, ...[...state.entries.values()].map((item) => item.detail.queuePosition)) + 1,
    );
    const claimExisting = options.claimExisting === true;
    return {
      completion: claimExisting || options.reuseRoot !== undefined ? "announced" : "pending",
      detail,
      filePaths: {},
      finalRoot: target.finalRoot,
      metadata: parsed.info ? Buffer.from(source as Uint8Array).toString("base64") : null,
      openedFiles: claimExisting ? undefined : [],
      operation: Promise.resolve(),
      paused: options.paused,
      readOnly: options.reuseRoot !== undefined,
      requested: true,
      reuseOperationId: options.reuseOperationId,
      source: detail.magnet,
      storageClaimed: claimExisting || retained !== null,
      storageFiles: claimExisting || !retained ? [] : retained.files,
      storageRoot: claimExisting || !retained ? root : (retained.root ?? root),
      torrent: null,
      validateRetained: !claimExisting && retained !== null,
    };
  }

  /** Registers the entry and admits it through the queue, completing a keyed operation. */
  async function register(
    entry: Entry,
    destination: Destination,
    options: TorrentAddOptions,
    fingerprint: string,
  ) {
    if (state.reuseTransition && options.reuseOperationId !== state.reuseTransition.id) {
      return problem(409, { detail: "Wait for shared data verification to finish" });
    }
    const { id } = entry.detail;
    if (options.operationKey) {
      db.insert(operationReceipts)
        .values({
          createdAt: Date.now(),
          id: options.operationKey,
          kind: "add",
          result: JSON.stringify({ fingerprint, id }),
          status: "pending",
          target: id,
        })
        .onConflictDoUpdate({ set: { status: "pending" }, target: operationReceipts.id })
        .run();
    }
    entry.detail.destinationId = (
      state.destinations.get(destination.id) ?? destinationForPath(destination.downloadPath)
    ).id;
    state.entries.set(id, entry);
    // Persist identity and metadata before the native engine starts any file or network effect.
    save(entry);
    if (options.operationKey) {
      db.update(operationReceipts)
        .set({ completedAt: Date.now(), status: "done" })
        .where(eq(operationReceipts.id, options.operationKey))
        .run();
    }
    const queued = await reconcileQueue(id);
    if (queued instanceof ElysiaStatus) {
      return queued;
    }
    save(entry);
    return { id };
  }

  function addFingerprint(id: string, options: TorrentAddOptions) {
    return new Bun.CryptoHasher("sha256")
      .update(
        JSON.stringify({
          destinationId: options.destinationId ?? null,
          downloadPath: options.downloadPath ?? null,
          id,
          paused: options.paused,
          trackers: options.trackers ?? [],
        }),
      )
      .digest("hex");
  }

  async function add(input: string | Uint8Array, options: TorrentAddOptions) {
    if (state.reuseTransition && options.reuseOperationId !== state.reuseTransition.id) {
      return problem(409, { detail: "Wait for shared data verification to finish" });
    }
    if (options.claimExisting && (!options.paused || typeof input === "string")) {
      return problem(400, {
        detail: "Existing files can only be imported paused with complete torrent metadata",
      });
    }
    const decoded = await decodeTorrent(input, options);
    if (decoded instanceof ElysiaStatus) {
      return decoded;
    }
    const { parsed } = decoded;
    const id = parsed.infoHash;
    const fingerprint = addFingerprint(id, options);
    const receipt = options.operationKey
      ? addReceipt(options.operationKey, id, fingerprint)
      : undefined;
    if (receipt) {
      return receipt;
    }
    const trackers = trackerUrls([...parsed.announce, ...(options.trackers ?? [])]);
    if (trackers instanceof ElysiaStatus) {
      return trackers;
    }
    parsed.announce = trackers;
    const target = await addTarget(id, options);
    if (target instanceof ElysiaStatus) {
      return target;
    }
    const retained = retainedStorage(id, target.savePath);
    const entry = newEntry(decoded, target, options, retained);
    const admitted = await admitTarget(entry, parsed, options, retained);
    if (admitted instanceof ElysiaStatus) {
      return admitted;
    }
    return await register(entry, target.destination, options, fingerprint);
  }

  function adoptFile(entry: Entry, file: AdoptionFile, reserved: StorageReservations) {
    const { complete, index, length, original, path: local, priority } = file;
    const { detail } = entry;
    detail.files[index] = {
      downloaded: complete ? length : 0,
      index,
      length,
      name: basename(local),
      path: local,
      priority,
      progress: complete ? 1 : 0,
    };
    if (local !== original) {
      entry.filePaths[original] = local;
    }
    if (file.padding) {
      return;
    }
    const path = admittedPath(detail.savePath, local, reserved);
    if (path instanceof ElysiaStatus) {
      return path;
    }
    const observed = Effect.runSync(
      Effect.result(Effect.try({ catch: (cause) => cause, try: () => exactLstatSync(path) })),
    );
    if (Result.isFailure(observed) || !complete || priority === "skip") {
      return Result.isFailure(observed)
        ? problem(409, { detail: "The files of this torrent cannot be read" })
        : undefined;
    }
    const existing = observed.success;
    if (!existing?.isFile() || existing.size !== length) {
      return problem(409, { detail: "The files of this torrent changed. Start the import again" });
    }
    entry.storageFiles.push({
      complete: true,
      ...fileIdentity(existing),
      mtimeMs: existing.mtimeMs,
      path: local,
      size: existing.size,
      verified: true,
    });
  }

  function adoptFiles(entry: Entry, parsed: Metainfo, { complete, files }: AdoptedTorrent) {
    const reserved = storageReservations(new Set());
    if (reserved instanceof ElysiaStatus) {
      return reserved;
    }
    for (const [index, file] of (parsed.files ?? []).entries()) {
      const original = canonicalPath(file.path);
      const padding = hasPadding(parsed, index);
      const { local, priority } = files.get(original) ?? { local: original, priority: "skip" };
      const refused = adoptFile(
        entry,
        {
          complete: complete && (padding || priority !== "skip"),
          index,
          length: file.length,
          original,
          padding,
          path: local,
          priority,
        },
        reserved,
      );
      if (refused) {
        return refused;
      }
    }
  }

  async function adopt(input: AdoptedTorrent) {
    const options = {
      claimExisting: true,
      currentPath: input.finalPath === null ? undefined : input.downloadPath,
      downloadPath: input.finalPath ?? input.downloadPath,
      paused: true,
    };
    const decoded = await decodeMetainfo(input.metadata);
    if (decoded instanceof ElysiaStatus) {
      return decoded;
    }
    const { parsed } = decoded;
    parsed.announce = [
      ...new Set(input.trackers.filter((url) => !(trackerUrls([url]) instanceof ElysiaStatus))),
    ];
    const target = await addTarget(parsed.infoHash, options);
    if (target instanceof ElysiaStatus) {
      return target;
    }
    const entry = newEntry(decoded, target, options, null);
    entry.imported = { checked: false, running: input.running && input.checkedFirst };
    entry.paused = input.checkedFirst || !input.running;
    entry.requested = false;
    const refused = adoptFiles(entry, parsed, input);
    if (refused) {
      return refused;
    }
    Object.assign(entry.detail, input.details);
    entry.detail.downloaded = entry.detail.files.reduce(
      (total, file) => total + (file.downloaded ?? 0),
      0,
    );
    return await register(entry, target.destination, options, "");
  }

  return { add, adopt };
}

export type TorrentAdd = ReturnType<typeof torrentAdd>;
