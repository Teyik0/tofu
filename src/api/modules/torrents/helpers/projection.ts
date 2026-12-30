import type { PluginState } from "../../plugins/model";
import type { TorrentChanges } from "./library-changes";
import { missingPieceLayersMessage } from "./metainfo";
import { seedingGoal } from "./policy";
import type { DashboardState, TorrentDetail, TorrentSummary } from "./types";

// Absolute POSIX or Windows paths embedded in engine messages.
const HOST_PATH = /(?:[A-Za-z]:\\|\\\\|\/)(?:[^\s'"`:]+[\\/])*[^\s'"`:]*/gu;

/** Removes host paths from free-form engine messages shown to every viewer. */
export function redactPaths(message: string | null) {
  return message === null ? null : message.replaceAll(HOST_PATH, "…");
}

export function localName(files: { path: string }[], name: string) {
  return files[0]?.path.split("/")[0] ?? name;
}

export function torrentLabel({ files, id, name }: TorrentDetail) {
  return `${localName(files, name)} (${id.slice(0, 8)})`;
}

/** Explicit allowlist projection of a torrent summary; new engine fields stay private. */
export function libraryTorrent(torrent: Omit<TorrentSummary, "folderIds">) {
  return {
    addedAt: torrent.addedAt,
    autoManaged: torrent.autoManaged,
    awaitingVerification: torrent.awaitingVerification === true,
    categoryId: torrent.categoryId,
    completedAt: torrent.completedAt,
    destinationId: torrent.destinationId,
    downloaded: torrent.downloaded,
    downloadLimit: torrent.downloadLimit,
    downloadSpeed: torrent.downloadSpeed,
    error: redactPaths(
      torrent.error ?? (torrent.missingPieceLayers ? missingPieceLayersMessage : null),
    ),
    eta: torrent.eta,
    fileCount: torrent.fileCount,
    firstLastPriority: torrent.firstLastPriority,
    forceStart: torrent.forceStart,
    id: torrent.id,
    length: torrent.length,
    name: torrent.localName,
    peers: torrent.peers,
    progress: torrent.progress,
    queuePosition: torrent.queuePosition,
    ratio: torrent.ratio,
    received: torrent.received,
    seedLimitReached: torrent.seedLimitReached,
    seeds: torrent.seeds,
    sharedData: torrent.sharedData === true,
    status: torrent.status,
    storageIssue: torrent.storageIssue
      ? { detectedAt: torrent.storageIssue.detectedAt, kind: torrent.storageIssue.kind }
      : null,
    strategy: torrent.strategy,
    superSeeding: torrent.superSeeding,
    swarmPeers: torrent.swarmPeers,
    swarmSeeds: torrent.swarmSeeds,
    tags: torrent.tags,
    uploaded: torrent.uploaded,
    uploadLimit: torrent.uploadLimit,
    uploadSpeed: torrent.uploadSpeed,
    verificationError: redactPaths(torrent.verificationError ?? null),
    waitingToSeed: torrent.waitingToSeed === true,
  };
}

export function libraryDetail(detail: TorrentDetail) {
  return {
    ...libraryTorrent({
      ...detail,
      fileCount: detail.files.length,
      localName: localName(detail.files, detail.name),
    }),
    activeSeconds: detail.activeSeconds,
    comment: detail.comment,
    createdBy: detail.createdBy,
    files: detail.files.map((file) => ({
      downloaded: file.downloaded,
      index: file.index,
      length: file.length,
      name: file.name,
      priority: file.priority,
      progress: file.progress,
    })),
    lastTransferAt: detail.lastTransferAt,
    pieceLength: detail.pieceLength,
    pieceMap: detail.pieceMap,
    pieces: detail.pieces,
    private: detail.private,
    seedIdleSeconds: detail.seedIdleSeconds,
    seeding: detail.seeding,
    seedSeconds: detail.seedSeconds,
    verifiedPieces: detail.verifiedPieces,
  };
}

export function hostDetail(
  detail: TorrentDetail,
  { destinations, settings }: Pick<DashboardState, "destinations" | "settings">,
) {
  return {
    files: detail.files.map((file) => ({ index: file.index, path: file.path })),
    finalPath: detail.finalPath,
    id: detail.id,
    magnet: detail.magnet,
    moveError: detail.moveError,
    peerList: detail.peerList,
    savePath: detail.savePath,
    seedingGoal: seedingGoal(
      detail,
      new Map(destinations.map((destination) => [destination.id, destination])),
      settings,
    ),
    storageIssue: detail.storageIssue,
    trackers: detail.trackers,
  };
}

export function libraryState(
  state: DashboardState,
  detail: TorrentDetail | null,
  server: { id: string; name: string },
  changes: (torrents: LibraryTorrent[]) => {
    torrentChanges: TorrentChanges;
    torrents: LibraryTorrent[];
  },
) {
  return {
    appearance: { theme: state.settings.theme },
    destinations: state.destinations.map((destination) => ({
      icon: destination.icon,
      id: destination.id,
      name: destination.name,
      pinned: destination.pinned,
    })),
    detail: detail ? libraryDetail(detail) : null,
    history: state.history,
    server,
    session: {
      active: state.session.active,
      downloadSpeed: state.session.downloadSpeed,
      freeSpace: state.session.freeSpace,
      // Proxy and socket details stay in the host state; every library viewer sees only the stop.
      networkError: state.session.networkError === null ? null : "Torrent networking is stopped",
      peers: state.session.peers,
      received: state.session.received,
      startedAt: state.session.startedAt,
      uploaded: state.session.uploaded,
      uploadSpeed: state.session.uploadSpeed,
    },
    ...changes(
      state.torrents.map((torrent) => ({
        ...libraryTorrent(torrent),
        folderIds: torrent.folderIds,
      })),
    ),
  };
}

export function hostState(state: DashboardState, plugins: PluginState[]) {
  return {
    destinations: state.destinations,
    enabledPlugins: plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.id),
    session: state.session,
    settings: state.settings,
  };
}

export type LibraryTorrent = ReturnType<typeof libraryTorrent> & Pick<TorrentSummary, "folderIds">;

export type LibraryTorrentDetail = ReturnType<typeof libraryDetail>;

export type LibraryState = ReturnType<typeof libraryState>;

export type HostState = ReturnType<typeof hostState>;

export type TorrentHostDetail = ReturnType<typeof hostDetail>;

/** Live workspace state: the shared library plus host details the caller may see. */
export interface LiveState extends LibraryState {
  detailHost: TorrentHostDetail | null;
  host: HostState | null;
}
