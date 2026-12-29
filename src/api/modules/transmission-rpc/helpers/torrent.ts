import { localName } from "../../torrents/helpers/projection";
import type { Settings } from "../../torrents/helpers/settings-model";
import type { TorrentDetail } from "../../torrents/helpers/types";

export const STATUS = {
  checking: 2,
  checkWait: 1,
  downloading: 4,
  downloadWait: 3,
  seeding: 6,
  seedWait: 5,
  stopped: 0,
};

export type RpcTorrentSource = Pick<
  TorrentDetail,
  | "activeSeconds"
  | "awaitingVerification"
  | "completedAt"
  | "downloaded"
  | "error"
  | "eta"
  | "files"
  | "finalPath"
  | "id"
  | "length"
  | "moveError"
  | "name"
  | "payloadUploaded"
  | "savePath"
  | "seeding"
  | "seedLimitReached"
  | "seedSeconds"
  | "status"
  | "storageIssue"
  | "tags"
  | "verificationError"
>;

function errorOf(torrent: RpcTorrentSource) {
  if (torrent.storageIssue) {
    return torrent.storageIssue.kind === "unfinished-operation"
      ? "Tofu has not finished moving this torrent's files. Open Tofu to resolve it."
      : "Tofu found a problem with this torrent's files or folder. Open Tofu to resolve it.";
  }
  if (torrent.moveError) {
    return "Tofu cannot move this finished download to its folder. Open Tofu to resolve it.";
  }
  return torrent.error || torrent.verificationError
    ? "Tofu stopped this torrent because of an error. Open Tofu to resolve it."
    : "";
}

function downloadStatus({ status }: RpcTorrentSource) {
  if (status === "paused") {
    return STATUS.stopped;
  }
  return status === "queued" ? STATUS.downloadWait : STATUS.downloading;
}

function completeStatus({ status }: RpcTorrentSource) {
  if (status === "paused") {
    return STATUS.stopped;
  }
  if (status === "queued") {
    return STATUS.seedWait;
  }
  return status === "seeding" ? STATUS.seeding : STATUS.checkWait;
}

function state(torrent: RpcTorrentSource) {
  const unavailable = { complete: false, error: "" };
  if (torrent.status === "moving" || torrent.status === "checking") {
    return { ...unavailable, status: STATUS.checking };
  }
  if (torrent.awaitingVerification) {
    return { ...unavailable, status: STATUS.checkWait };
  }
  const error = errorOf(torrent);
  if (error) {
    return { complete: false, error, status: STATUS.stopped };
  }
  const downloaded =
    torrent.completedAt !== null &&
    torrent.files.some((file) => file.priority !== "skip") &&
    torrent.files.every((file) => file.priority === "skip" || file.progress === 1);
  if (!downloaded) {
    return { ...unavailable, status: downloadStatus(torrent) };
  }
  if (torrent.finalPath) {
    return { ...unavailable, status: STATUS.checking };
  }
  const status = completeStatus(torrent);
  return { complete: status !== STATUS.checkWait, error: "", status };
}

function seedLimits(torrent: RpcTorrentSource, defaults: Settings["seeding"], stopped: boolean) {
  const { seeding, seedLimitReached } = torrent;
  const ratio = seeding.ratio ?? defaults.ratio;
  const minutes = seeding.minutes ?? defaults.minutes;
  const ownLimits = seeding.ratio !== null || seeding.minutes !== null;
  const inactive = seedLimitReached === "inactive" && !ownLimits;
  const reached =
    stopped && (seedLimitReached === "ratio" || seedLimitReached === "time" || inactive);
  const limit = Math.ceil(Math.max(0, minutes));
  const seeded = Math.floor(torrent.seedSeconds);
  const timed = minutes >= 0 || (reached && inactive);
  let secondsSeeding = seeded;
  if (reached && seedLimitReached !== "ratio") {
    secondsSeeding = Math.max(seeded, limit * 60 + 1);
  } else if (timed) {
    secondsSeeding = Math.min(seeded, limit * 60);
  }
  return {
    isFinished: reached,
    secondsSeeding,
    seedIdleLimit: limit,
    seedIdleMode: timed ? 1 : 2,
    seedRatioLimit: Math.max(0, ratio),
    seedRatioMode: ratio >= 0 && (reached || !stopped) ? 1 : 2,
  };
}

export function rpcTorrent(torrent: RpcTorrentSource, defaults: Settings["seeding"]) {
  const { complete, error, status } = state(torrent);
  const downloaded = torrent.downloaded ?? 0;
  const left = torrent.files.reduce(
    (sum, file) =>
      file.priority === "skip" ? sum : sum + Math.max(0, file.length - (file.downloaded ?? 0)),
    0,
  );
  return {
    downloadDir: torrent.finalPath ?? torrent.savePath,
    downloadedEver: downloaded,
    errorString: error,
    eta: torrent.eta === null ? -1 : Math.ceil(torrent.eta),
    "file-count": torrent.files.length,
    fileCount: torrent.files.length,
    hashString: torrent.id,
    labels: torrent.tags,
    leftUntilDone: complete ? 0 : Math.max(1, left),
    name: localName(torrent.files, torrent.name),
    secondsDownloading: Math.max(0, Math.floor(torrent.activeSeconds - torrent.seedSeconds)),
    status,
    totalSize: torrent.length,
    uploadedEver: torrent.payloadUploaded,
    ...seedLimits(torrent, defaults, complete && status === STATUS.stopped),
  };
}
