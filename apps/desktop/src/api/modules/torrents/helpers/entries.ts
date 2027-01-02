import type { Engine } from "@zigtorrent/sdk";
import { problem } from "elysia";

import type { DatabaseInstance as Database } from "../../../lib/db";
import type { Destination } from "../../destinations/model";
import type { ExactStats } from "./file-identity";
import type {
  NativeClient,
  NativeTorrent as Torrent,
  OpenOptions as TorrentNetworkOptions,
} from "./native";
import type { TorrentTransport } from "./network";
import type { TorrentNetworkConfig } from "./network-model";
import type { Settings } from "./settings-model";
import { peers } from "./stats";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import { verifiedFileBytes } from "./storage";
import type {
  EngineChange,
  FilePriority,
  FileStats,
  LimitRemoval,
  SpeedSample,
  TorrentCompletion,
  TorrentDetail,
  TorrentStorageIssue,
  TrackerStats,
} from "./types";

export type CompletionState = "pending" | "reached" | "announced";

interface OperationHold {
  error: string | null;
  operationIds: string[];
  storageIssue: TorrentStorageIssue | null;
}

export interface StorageClaim {
  paths: string[];
  savePath: string;
}

export interface ImportState {
  checked: boolean;
  running: boolean;
}

export interface FinishedFile {
  file: FileStats;
  path: string;
  stored: ExactStats;
}

export interface Entry {
  awaitingVerification?: boolean;
  checkOrder?: number;
  completion: CompletionState;
  datedAt?: number;
  detail: TorrentDetail;
  filePaths: Record<string, string>;
  finalRoot: StorageIdentity | null;
  finished?: { at: number; files: Promise<FinishedFile[]> };
  flushing?: Promise<unknown>;
  hold?: OperationHold;
  imported?: ImportState;
  lastReadAt?: number;
  locating?: boolean;
  metadata: string | null;
  moveRetry?: { at: number; failures: number; finalPath: string };
  moving?: boolean;
  oldPartsFile?: boolean;
  openedFiles?: (string | null)[];
  operation: Promise<void>;
  otherClaim?: StorageClaim;
  paused: boolean;
  placed?: boolean[];
  provenBytes?: (number | null)[];
  queued?: boolean;
  readOnly?: boolean;
  recording?: Promise<void>;
  recordingAt?: number;
  redate?: () => void;
  removalRetryAt?: number;
  requested?: boolean;
  reselected?: Map<string, number>;
  reuseOperationId?: string;
  seen?: Map<string, Promise<Map<string, FinishedFile>> | null>;
  source: string;
  storageClaimed: boolean;
  storageFiles: StoredFileIdentity[];
  storageRoot: StorageIdentity | null;
  torrent: Torrent | null;
  unwatch?: () => void;
  validateRetained?: boolean;
  verifying?: AbortController;
}

export type StoredEntry = Pick<Entry, "source" | "paused" | "detail"> & {
  checkOrder?: number;
  completion?: CompletionState;
  finalRoot?: StorageIdentity | null;
  readOnly?: boolean;
  reuseOperationId?: string;
  filePaths?: Record<string, string>;
  hold?: OperationHold;
  imported?: ImportState;
  openedFiles?: (string | null)[];
  placed?: boolean[];
  provenBytes?: (number | null)[];
  storageClaimed?: boolean;
  storageRoot?: StorageIdentity | null;
  storageFiles?: StoredFileIdentity[];
  validateRetained?: boolean;
};

export interface EngineOpenOptions {
  dataDir: string;
  defaultNetwork: Partial<TorrentNetworkConfig>;
  downloadPath: string;
  mode: "desktop" | "server";
  network: TorrentNetworkOptions;
}

export interface TorrentAddOptions {
  /** Internal creation import: register existing data paused; verify it before allowing transfer. */
  claimExisting?: boolean;
  currentPath?: string;
  destinationId?: string;
  downloadPath?: string;
  operationKey?: string;
  paused: boolean;
  /** Remote callers may download torrent files from public addresses only, without redirects. */
  publicOnly?: boolean;
  reuseOperationId?: string;
  reuseRoot?: string;
  trackers?: string[];
}

export interface AdoptedFile {
  local: string;
  priority: FilePriority;
}

export interface AdoptedTorrent {
  checkedFirst: boolean;
  complete: boolean;
  details: Partial<TorrentDetail>;
  downloadPath: string;
  files: Map<string, AdoptedFile>;
  finalPath: string | null;
  metadata: Uint8Array;
  running: boolean;
  trackers: string[];
}

/** Mutable engine state, owned by the engine and shared with each of its parts. */
export interface EngineState {
  alternateActive: boolean | null;
  appliedDownloadLimit: number | null;
  appliedUploadLimit: number | null;
  client: NativeClient | null;
  /** Entries whose only change is their activity clock, persisted less often. */
  clockedEntries: Set<Entry>;
  closed: boolean;
  closing: PromiseWithResolvers<void>;
  completionListener: ((completion: TorrentCompletion) => void) | null;
  completionMove: AbortController | null;
  completionOperation: Promise<void> | null;
  /** The running destination move or rename; other storage operations wait for it. */
  destinationOperation: Promise<unknown> | null;
  destinations: Map<string, Destination>;
  dirtyEntries: Set<Entry>;
  diskCheck: Promise<void> | null;
  entries: Map<string, Entry>;
  entryStructures: Map<Entry, string>;
  freeSpace: number | null;
  history: SpeedSample[];
  lastClockPersistAt: number;
  lastDiskAt: number;
  lastNetworkAttempt: number;
  lastPersistAt: number;
  lastStorageAt: number;
  lastTelemetryAt: number;
  lastTick: number;
  listeners: Set<(change: EngineChange) => void>;
  movingDestinations: Set<string>;
  networkError: string | null;
  networkOperation: Promise<void> | null;
  networkRequests: Map<string, AbortController>;
  persistedEntries: Map<Entry, string>;
  persistedMetadata: Map<Entry, string | null>;
  queueOperation: Promise<void> | null;
  ranges: Map<string, { id: string; controller: AbortController }>;
  readAhead: Map<string, { id: string; release: () => void; timer: ReturnType<typeof setTimeout> }>;
  ready: boolean;
  received: number;
  recovery: Promise<void> | null;
  removalListener: ((removals: LimitRemoval[]) => void) | null;
  /** The running shared data operation; it blocks other storage and network changes. */
  reuseTransition: {
    id: string;
    controller: AbortController;
    done: Promise<void>;
    phase: "draining" | "verifying";
  } | null;
  sampledReceived: number;
  sampledUploaded: number;
  shutdown: AbortController;
  startedAt: number;
  stateRevision: number;
  storageCheck: Promise<void> | null;
  telemetryRevision: number;
  telemetryTimer: ReturnType<typeof setTimeout> | null;
  telemetryValues: (number | string)[];
  timer: ReturnType<typeof setInterval>;
  trafficDirty: boolean;
  transport: TorrentTransport | null;
  uploaded: number;
}

/** Dependencies and state handed explicitly to every engine part. */
export interface EngineContext {
  readonly db: Database;
  readonly engine: Engine;
  readonly options: EngineOpenOptions;
  readonly settings: Settings;
  readonly state: EngineState;
}

export const databaseFullMessage =
  "The application database is full. Free space on its volume, then resume the download.";

export function canonicalPath(filePath: string) {
  return filePath.replaceAll("\\", "/");
}

const trackerProtocols = new Set(["http:", "https:", "udp:", "ws:", "wss:"]);
export function trackerUrls(urls: string[]) {
  const values = [...new Set(urls.map((value) => value.trim()).filter(Boolean))];
  for (const value of values) {
    const url = URL.parse(value);
    if (!(url && trackerProtocols.has(url.protocol))) {
      return problem(400, {
        detail: "Trackers must use valid HTTP, HTTPS, UDP, or WebSocket URLs",
      });
    }
  }
  return values;
}

export function trackerStats(url: string): TrackerStats {
  return {
    interval: null,
    lastAnnounce: null,
    leeches: null,
    message: null,
    seeds: null,
    status: "waiting",
    url,
  };
}

export function downloadComplete({ detail, torrent }: Entry) {
  return torrent?.ready
    ? torrent.done
    : detail.completedAt !== null &&
        detail.files.every(({ priority, progress }) => priority === "skip" || progress === 1);
}

export function entryStatus(entry: Entry): TorrentDetail["status"] {
  if (entry.moving) {
    return "moving";
  }
  if (entry.verifying) {
    return "checking";
  }
  if (entry.paused) {
    return "paused";
  }
  if (entry.detail.error) {
    return "error";
  }
  if (entry.queued || entry.torrent?.waiting) {
    return "queued";
  }
  if (!entry.torrent?.ready) {
    return entry.torrent?.metadata ? "checking" : "metadata";
  }
  if (entry.torrent.rechecking) {
    return "checking";
  }
  // biome-ignore lint/suspicious/noUnnecessaryConditions: Native callbacks change this field after construction.
  if (entry.torrent.done) {
    return "seeding";
  }
  return entry.torrent.downloadSpeed > 0 ? "downloading" : "idle";
}

function selectedBytes<File extends { downloaded: number | null; length: number }>(
  { downloaded, length }: TorrentDetail,
  files: File[],
  skipped: (file: File) => boolean,
) {
  if (files.length === 0) {
    return { downloaded: downloaded ?? 0, length };
  }
  const selected = { downloaded: 0, length: 0 };
  for (const file of files) {
    if (!skipped(file)) {
      selected.downloaded += file.downloaded ?? 0;
      selected.length += file.length;
    }
  }
  return selected;
}

const savedSelection = (detail: TorrentDetail) =>
  selectedBytes(detail, detail.files, (file) => file.priority === "skip");

const liveSelection = (detail: TorrentDetail, torrent: Torrent) =>
  selectedBytes(detail, torrent.files, (file) => file.priority === 0);

function progressOf(detail: TorrentDetail, selected: TorrentDetail["selected"]) {
  if (selected.length > 0) {
    return selected.downloaded / selected.length;
  }
  return detail.length > 0 ? (detail.downloaded ?? 0) / detail.length : 0;
}

export function savedProgress(detail: TorrentDetail) {
  return progressOf(detail, savedSelection(detail));
}

function summarizeTransfer(detail: TorrentDetail, torrent: Torrent) {
  detail.name = torrent.name;
  detail.length = torrent.length;
  detail.downloaded = torrent.downloaded;
  detail.selected = liveSelection(detail, torrent);
  detail.progress = progressOf(detail, detail.selected);
  const { downloaded, length } = detail.selected;
  detail.eta =
    detail.downloadSpeed > 0 && length > 0 ? (length - downloaded) / detail.downloadSpeed : null;
  detail.seeds = torrent.peers.filter((peer) => peer.progress === 1).length;
}

function waitsToSeed(entry: Entry) {
  const { queued, torrent } = entry;
  return queued
    ? downloadComplete(entry)
    : torrent?.waiting === true && torrent.ready && torrent.done;
}

export function summarizeTorrent(entry: Entry): TorrentDetail {
  const { torrent, detail } = entry;
  detail.awaitingVerification = entry.awaitingVerification === true;
  detail.missingPieceLayers = torrent?.missingPieceLayers === true;
  detail.sharedData = entry.readOnly === true;
  detail.status = entryStatus(entry);
  detail.waitingToSeed = detail.status === "queued" && waitsToSeed(entry);
  detail.downloadSpeed = torrent?.downloadSpeed ?? 0;
  detail.uploadSpeed = torrent?.uploadSpeed ?? 0;
  detail.peers = torrent?.numPeers ?? 0;
  if (torrent?.ready) {
    summarizeTransfer(detail, torrent);
  } else {
    detail.selected = savedSelection(detail);
    if (torrent && !detail.missingPieceLayers && detail.status === "checking") {
      const verifiedSoFar = liveSelection(detail, torrent);
      detail.progress = progressOf(detail, verifiedSoFar);
    } else if (!torrent && detail.progress !== null) {
      detail.progress = progressOf(detail, detail.selected);
    }
  }
  const seeds = detail.trackers.flatMap((row) => (row.seeds === null ? [] : [row.seeds]));
  const leeches = detail.trackers.flatMap((row) => (row.leeches === null ? [] : [row.leeches]));
  detail.swarmSeeds = seeds.length ? Math.max(...seeds) : null;
  detail.swarmPeers = leeches.length ? Math.max(...leeches) : null;
  if (!torrent) {
    detail.peerList = [];
    detail.seeds = 0;
    detail.eta = null;
  }
  if (entry.paused) {
    for (const row of detail.trackers) {
      row.status = "paused";
    }
  }
  detail.ratio =
    detail.downloaded !== null && detail.downloaded > 0
      ? detail.payloadUploaded / detail.downloaded
      : null;
  return detail;
}

export function refreshFiles(entry: Entry, torrent: Torrent) {
  const { detail } = entry;
  const priorities = new Map(detail.files.map((file) => [canonicalPath(file.path), file.priority]));
  detail.files = torrent.files.map((file, index) => {
    const downloaded = verifiedFileBytes(torrent, file);
    return {
      downloaded,
      index,
      length: file.length,
      name: file.name,
      path: canonicalPath(file.path),
      priority: priorities.get(canonicalPath(file.path)) ?? "normal",
      progress: file.length ? downloaded / file.length : 1,
    };
  });
}

export function buildDetail(entry: Entry): TorrentDetail {
  const detail = summarizeTorrent(entry);
  const { torrent } = entry;
  if (torrent?.ready) {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Native callbacks change this field after construction.
    detail.comment = torrent.comment || "";
    // biome-ignore lint/suspicious/noUnnecessaryConditions: Native callbacks change this field after construction.
    detail.createdBy = torrent.createdBy || "";
    detail.pieceLength = torrent.pieceLength;
    const { pieces } = torrent;
    const bins = Math.min(100, pieces.length);
    detail.pieces = pieces.length;
    detail.verifiedPieces = pieces.filter((piece) => piece === null).length;
    detail.pieceMap = Array.from({ length: bins }, (_, bin) => {
      const from = Math.floor((bin * pieces.length) / bins);
      const to = Math.floor(((bin + 1) * pieces.length) / bins);
      return pieces.slice(from, to).filter((piece) => piece === null).length / (to - from);
    });
    refreshFiles(entry, torrent);
    detail.peerList = peers(torrent);
    detail.seeds = detail.peerList.filter((peer) => peer.progress === 1).length;
  }
  return detail;
}
