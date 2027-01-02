import type { Destination } from "../../destinations/model";
import type { TorrentTransport } from "./network";
import type { SeedingRule, Settings } from "./settings-model";

export type TorrentStatus =
  | "metadata"
  | "checking"
  | "moving"
  | "downloading"
  | "seeding"
  | "paused"
  | "queued"
  | "idle"
  | "error";

export type FilePriority = "skip" | "normal" | "high";

export interface TrackerStats {
  interval: number | null;
  lastAnnounce: number | null;
  leeches: number | null;
  message: string | null;
  seeds: number | null;
  status: "waiting" | "announcing" | "working" | "error" | "paused";
  url: string;
}

export interface FileStats {
  downloaded: number | null;
  index: number;
  length: number;
  name: string;
  path: string;
  priority: FilePriority;
  progress: number | null;
}

export interface TorrentStorageIssue {
  detectedAt: number;
  kind:
    | "missing-files"
    | "modified-files"
    | "storage-unavailable"
    | "permission-denied"
    | "no-space"
    | "invalid-path"
    | "io-error"
    | "unfinished-operation";
  message: string;
  paths: string[];
}

export interface PeerStats {
  address: string;
  client: string;
  downloaded: number;
  downloadSpeed: number;
  flags: string;
  id: string;
  ip: string | null;
  progress: number | null;
  transport: string;
  uploaded: number;
  uploadSpeed: number;
}

export interface TorrentSummary {
  addedAt: number;
  autoManaged: boolean;
  awaitingVerification?: boolean;
  categoryId: string | null;
  completedAt: number | null;
  destinationId: string;
  downloaded: number | null;
  downloadLimit: number;
  downloadSpeed: number;
  error: string | null;
  eta: number | null;
  /** Number of files in the torrent, 0 until its metadata is known. */
  fileCount: number;
  firstLastPriority: boolean;
  folderIds: string[];
  forceStart: boolean;
  id: string;
  length: number;
  localName: string;
  missingPieceLayers?: boolean;
  name: string;
  peers: number;
  progress: number | null;
  queuePosition: number;
  ratio: number | null;
  received: number;
  seedLimitReached: "ratio" | "time" | "inactive" | null;
  seeds: number;
  selected: { downloaded: number; length: number };
  sharedData?: boolean;
  status: TorrentStatus;
  storageIssue: TorrentStorageIssue | null;
  strategy: "rarest" | "sequential";
  superSeeding: boolean;
  swarmPeers: number | null;
  swarmSeeds: number | null;
  tags: string[];
  uploaded: number;
  uploadLimit: number;
  uploadSpeed: number;
  verificationError?: string | null;
  waitingToSeed?: boolean;
}

/** The file list replaces the summary's derived `fileCount`. */
export interface TorrentDetail extends Omit<
  TorrentSummary,
  "fileCount" | "folderIds" | "localName"
> {
  activeSeconds: number;
  comment: string;
  createdBy: string;
  files: FileStats[];
  finalPath: string | null;
  lastTransferAt: number | null;
  magnet: string;
  moveError: string | null;
  payloadUploaded: number;
  peerList: PeerStats[];
  pieceLength: number;
  pieceMap: number[];
  pieces: number;
  private: boolean;
  savePath: string;
  seedIdleSeconds: number;
  seeding: SeedingRule;
  seedSeconds: number;
  trackers: TrackerStats[];
  verifiedPieces: number | null;
}

export interface SpeedSample {
  download: number;
  time: number;
  upload: number;
}

export interface SessionStats {
  active: number;
  alternateSpeedActive: boolean;
  dhtNodes: number;
  downloadSpeed: number;
  engine: string;
  freeSpace: number | null;
  mode: "desktop" | "server";
  networkEffective: TorrentTransport["effective"] | null;
  networkError: string | null;
  peers: number;
  port: number;
  received: number;
  startedAt: number;
  uploaded: number;
  uploadSpeed: number;
}

export interface DashboardState {
  destinations: Destination[];
  detail: TorrentDetail | null;
  history: SpeedSample[];
  session: SessionStats;
  settings: Settings;
  torrents: TorrentSummary[];
}

export interface LimitRemoval {
  folder: string;
  id: string;
  name: string;
  reason: NonNullable<TorrentSummary["seedLimitReached"]>;
  removedAt: number;
  rule: { from: "torrent" | "tracker" | "category" | "server"; name: string | null };
}

export interface TorrentCompletion {
  category: string | null;
  completedAt: number;
  contentPath: string;
  files: number;
  infoHash: string;
  name: string;
  pendingMoveTo: string | null;
  savePath: string;
  size: number;
  tags: string[];
}

export interface EngineChange {
  kind: "state" | "telemetry";
  stateRevision: number;
  telemetryRevision: number;
}
