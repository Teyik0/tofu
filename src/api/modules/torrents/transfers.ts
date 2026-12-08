import { ElysiaStatus, problem } from "elysia";

import { operationLog } from "../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import { buildDetail } from "./entries";
import type { TorrentPersistence } from "./persistence";
import type { TorrentStorageIssue } from "./types";

/** Per-torrent operation queue and the native transfer primitives every operation shares. */
export function torrentTransfers(ctx: EngineContext, persistence: TorrentPersistence) {
  const { options: engineOptions, state } = ctx;
  const { save } = persistence;

  function cancelRange(request: string) {
    state.ranges.get(request)?.controller.abort();
  }

  function cancelRanges(id?: string) {
    for (const range of state.ranges.values()) {
      if (id === undefined || range.id === id) {
        range.controller.abort();
      }
    }
    for (const [playing, readAhead] of state.readAhead) {
      if (id === undefined || readAhead.id === id) {
        clearTimeout(readAhead.timer);
        readAhead.release();
        state.readAhead.delete(playing);
      }
    }
  }

  async function stop(entry: Entry) {
    cancelRanges(entry.detail.id);
    const { torrent } = entry;
    if (!torrent) {
      return;
    }
    buildDetail(entry);
    entry.unwatch?.();
    entry.torrent = null;
    const { client } = state;
    if (client?.torrents.get(entry.detail.id)) {
      await new Promise<void>((resolve, reject) =>
        client.remove(torrent.infoHash, { destroyStore: false }, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    }
  }

  async function serial<Result>(
    entry: Entry,
    action: () => Result,
    options?: { checkpoint: boolean },
  ) {
    if (state.reuseTransition || state.networkOperation) {
      return problem(409, {
        detail: "Wait for the network or shared data operation to finish before changing a torrent",
      });
    }
    if (entry.moving) {
      return problem(409, { detail: "This torrent's files are being moved. Try again afterward." });
    }
    const previous = entry.operation;
    const reserved = Promise.withResolvers<void>();
    entry.operation = reserved.promise;
    using reservation = new DisposableStack();
    reservation.defer(() => reserved.resolve());
    await Promise.allSettled([previous]);
    if (state.entries.get(entry.detail.id) !== entry) {
      return problem(404, { detail: "Torrent not found" });
    }
    const result = await action();
    if (result instanceof ElysiaStatus) {
      return result;
    }
    if (state.entries.get(entry.detail.id) === entry) {
      if (options?.checkpoint) {
        state.dirtyEntries.add(entry);
      } else {
        save(entry);
      }
    }
    return result;
  }

  function applyRuntimeOptions(entry: Entry) {
    const { torrent, detail } = entry;
    if (!torrent || ("destroyed" in torrent && torrent.destroyed)) {
      return;
    }
    const complete = detail.pieces > 0 && detail.verifiedPieces === detail.pieces;
    torrent.configure({
      downloadLimit: detail.downloadLimit,
      strategy: detail.strategy,
      uploadLimit: detail.uploadLimit,
      // biome-ignore lint/suspicious/noUnnecessaryConditions: Native callbacks change this field after construction.
      ...(torrent.ready && (!detail.superSeeding || complete)
        ? { superSeed: detail.superSeeding }
        : {}),
    });
  }

  function selectFiles(entry: Entry) {
    if (!entry.torrent?.ready) {
      return;
    }
    entry.torrent.setPriorities(
      entry.detail.files.map((file) => file.priority),
      entry.detail.firstLastPriority,
    );
  }

  function markStorageIssue(entry: Entry, issue: TorrentStorageIssue) {
    const { emit, log } = operationLog();
    log.set({
      component: "storage",
      context: {
        expected: entry.storageRoot,
        issue,
        savePath: entry.detail.savePath,
        torrentId: entry.detail.id,
      },
      dataDir: engineOptions.dataDir,
      operation: "blocked",
    });
    log.setLevel("warn");
    emit();
    entry.detail.storageIssue = issue;
    entry.detail.error = issue.message;
    entry.detail.downloaded = null;
    entry.detail.progress = null;
    entry.detail.completedAt = null;
    entry.detail.eta = null;
    entry.detail.verifiedPieces = null;
    entry.detail.pieceMap = [];
    const affectedPaths = new Set(issue.paths);
    for (const file of entry.detail.files) {
      if (affectedPaths.has(file.path)) {
        file.downloaded = null;
        file.progress = null;
      }
    }
    save(entry);
  }

  async function blockStorage(entry: Entry, issue: TorrentStorageIssue) {
    await stop(entry);
    markStorageIssue(entry, issue);
  }

  return {
    applyRuntimeOptions,
    blockStorage,
    cancelRange,
    cancelRanges,
    markStorageIssue,
    selectFiles,
    serial,
    stop,
  };
}

export type TorrentTransfers = ReturnType<typeof torrentTransfers>;
