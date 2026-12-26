import * as v from "valibot";

const httpOrigin = /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/u;
const absolutePath = /^\/(?![/\\])/u;

export const transmissionServerSchema = v.strictObject({
  enabled: v.optional(v.boolean()),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  origin: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(2048),
    v.check((value) => httpOrigin.test(value), "Use an http or https origin"),
    v.check((value) => URL.canParse(value), "Use a valid origin"),
    v.check((value) => {
      if (!URL.canParse(value)) {
        return true;
      }
      const url = new URL(value);
      return url.username === "" && url.password === "";
    }, "Keep credentials out of the origin; use the username and password fields"),
  ),
  password: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(512)))),
  rpcPath: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(1024),
    v.check((value) => absolutePath.test(value), "The RPC path must start with /"),
  ),
  username: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(512)))),
});

export const transmissionActionSchema = v.strictObject({
  action: v.picklist(["start", "stop", "start-now", "verify", "reannounce"]),
  ids: v.pipe(
    v.array(v.pipe(v.number(), v.integer(), v.minValue(0))),
    v.minLength(1),
    v.maxLength(500),
  ),
});

export const transmissionRemoveSchema = v.strictObject({
  deleteLocalData: v.optional(v.boolean()),
  ids: v.pipe(
    v.array(v.pipe(v.number(), v.integer(), v.minValue(0))),
    v.minLength(1),
    v.maxLength(500),
  ),
});

export const transmissionAddSchema = v.strictObject({
  downloadDir: v.optional(v.pipe(v.string(), v.maxLength(4096))),
  paused: v.optional(v.boolean()),
  source: v.pipe(v.string(), v.minLength(1), v.maxLength(16_384)),
});

export const transmissionLimitsSchema = v.strictObject({
  altSpeedEnabled: v.optional(v.boolean()),
  downloadLimit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  downloadLimited: v.optional(v.boolean()),
  idleSeedingLimit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  idleSeedingLimitEnabled: v.optional(v.boolean()),
  peerLimitGlobal: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  peerLimitPerTorrent: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  seedRatioLimit: v.optional(v.pipe(v.number(), v.minValue(0))),
  seedRatioLimited: v.optional(v.boolean()),
  uploadLimit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  uploadLimited: v.optional(v.boolean()),
});

export const transmissionFilesSchema = v.strictObject({
  wanted: v.pipe(v.array(v.pipe(v.number(), v.integer(), v.minValue(0))), v.maxLength(100_000)),
});

export type TransmissionServerInput = v.InferOutput<typeof transmissionServerSchema>;
export type TransmissionLimitsInput = v.InferOutput<typeof transmissionLimitsSchema>;
export type TransmissionFilesInput = v.InferOutput<typeof transmissionFilesSchema>;
export type TransmissionActionInput = v.InferOutput<typeof transmissionActionSchema>;
export type TransmissionAddInput = v.InferOutput<typeof transmissionAddSchema>;
export type TransmissionRemoveInput = v.InferOutput<typeof transmissionRemoveSchema>;

export type TransmissionTorrentState =
  | "stopped"
  | "check-wait"
  | "checking"
  | "download-wait"
  | "downloading"
  | "seed-wait"
  | "seeding"
  | "isolated";

export interface TransmissionServer {
  enabled: boolean;
  hasPassword: boolean;
  id: string;
  name: string;
  origin: string;
  rpcPath: string;
  username: string | null;
}

export interface TransmissionTorrent {
  addedDate: number;
  bandwidthPriority: number;
  doneDate: number | null;
  downloadDir: string;
  downloadedEver: number;
  error: number;
  errorString: string;
  eta: number | null;
  id: number;
  infoHash: string;
  isFinished: boolean;
  leftUntilDone: number;
  name: string;
  peersConnected: number;
  peersGettingFromUs: number;
  peersSendingToUs: number;
  progress: number;
  queuePosition: number;
  rateDownload: number;
  rateUpload: number;
  ratio: number | "infinite" | null;
  sizeWhenDone: number;
  state: TransmissionTorrentState;
  status: number;
  totalSize: number;
  uploadedEver: number;
}

export interface TransmissionSession {
  activeTorrentCount: number;
  altSpeedEnabled: boolean;
  downloadDir: string;
  downloadLimit: number;
  downloadLimited: boolean;
  downloadSpeed: number;
  idleSeedingLimit: number;
  idleSeedingLimitEnabled: boolean;
  pausedTorrentCount: number;
  peerLimitGlobal: number;
  peerLimitPerTorrent: number;
  rpcVersion: number;
  seedRatioLimit: number;
  seedRatioLimited: boolean;
  torrentCount: number;
  uploadLimit: number;
  uploadLimited: boolean;
  uploadSpeed: number;
  version: string;
}

export interface TransmissionState {
  fetchedAt: number;
  server: TransmissionServer;
  session: TransmissionSession;
  torrents: TransmissionTorrent[];
}

export interface TransmissionFile {
  downloaded: number;
  index: number;
  length: number;
  name: string;
  priority: number;
  wanted: boolean;
}

export interface TransmissionTracker {
  announce: string;
  id: number;
  lastAnnounceResult: string | null;
  lastAnnounceSucceeded: boolean | null;
  leecherCount: number | null;
  seederCount: number | null;
  tier: number;
}

export interface TransmissionPeer {
  address: string;
  clientName: string;
  isDownloadingFrom: boolean;
  isEncrypted: boolean;
  isIncoming: boolean;
  isUploadingTo: boolean;
  peerIsChoked: boolean;
  peerIsInterested: boolean;
  port: number;
  progress: number;
  rateToClient: number;
  rateToPeer: number;
}

export interface TransmissionTorrentDetail extends TransmissionTorrent {
  comment: string;
  creator: string;
  dateCreated: number;
  downloadLimit: number;
  downloadLimited: boolean;
  files: TransmissionFile[];
  honorsSessionLimits: boolean;
  isPrivate: boolean;
  magnetLink: string;
  peers: TransmissionPeer[];
  pieceCount: number;
  pieceSize: number;
  secondsDownloading: number;
  secondsSeeding: number;
  seedIdleLimit: number;
  seedIdleMode: number;
  seedRatioLimit: number;
  seedRatioMode: number;
  trackers: TransmissionTracker[];
  uploadLimit: number;
  uploadLimited: boolean;
}
