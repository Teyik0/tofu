import { SQLiteError } from "bun:sqlite";

import { DrizzleQueryError } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { settledOrLogged } from "../../../lib/db";
import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import { buildDetail } from "./entries";
import type { Unsettled } from "./interrupted-files";
import { interruptedFileReasons } from "./interrupted-files";
import type { NativeTorrent } from "./native";
import type { TorrentPersistence } from "./persistence";
import { claimFiles, closingFiles, recordUnseenFiles } from "./storage-paths";
import type { TorrentStorageIssue } from "./types";

export const recordingTimeout = 60_000;
export const recordingMessage =
  "The downloaded files are still being written to their drive. Try again later.";

/** Per-torrent operation queue and the native transfer primitives every operation shares. */
export function torrentTransfers(ctx: EngineContext, persistence: TorrentPersistence) {
  const { options: engineOptions, state } = ctx;
  const { save } = persistence;
  let settling = Promise.resolve();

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

  function interruptVerifications() {
    for (const entry of state.entries.values()) {
      entry.verifying?.abort();
    }
  }

  function claimOpened(entry: Entry, { accepted, placed }: NativeTorrent, placedOnly = false) {
    const { openedFiles, storageClaimed, validateRetained } = entry;
    if (storageClaimed && !validateRetained) {
      claimFiles(entry, ({ index, priority }) => {
        const opened = placedOnly
          ? priority !== "skip" && placed?.[index] === true
          : priority !== "skip" || accepted.has(index);
        return opened && !openedFiles?.[index];
      });
    }
  }

  function recordOpened(entry: Entry, placedOnly = entry.torrent?.placing) {
    const { torrent } = entry;
    const writing = torrent !== null && !torrent.paused && !torrent.verifying;
    if (writing) {
      claimOpened(entry, torrent, placedOnly);
    }
    return writing;
  }

  async function stop(entry: Entry): Promise<void> {
    cancelRanges(entry.detail.id);
    const { torrent } = entry;
    if (!torrent) {
      return;
    }
    const placed = await torrent.placement();
    if (entry.torrent !== torrent) {
      return await stop(entry);
    }
    entry.placed = placed;
    buildDetail(entry);
    const writing = recordOpened(entry);
    entry.unwatch?.();
    const redate = closingFiles(entry);
    entry.torrent = null;
    const { client } = state;
    if (client?.torrents.get(entry.detail.id)) {
      await new Promise<void>((resolve, reject) =>
        client.remove(torrent.infoHash, { destroyStore: false }, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
      redate();
    }
    if (writing) {
      claimOpened(entry, torrent);
    }
    await Effect.runPromise(
      Effect.ignore(Effect.tryPromise(async () => await recordUnseenFiles(entry))),
    );
  }

  function busyProblem(entry: Entry) {
    if (state.reuseTransition || state.networkOperation) {
      return problem(409, {
        detail: "Wait for the network or shared data operation to finish before changing a torrent",
      });
    }
    if (entry.moving) {
      return problem(409, { detail: "This torrent's files are being moved. Try again afterward." });
    }
    if (entry.verifying && !entry.verifying.signal.aborted) {
      return problem(409, {
        detail: "Wait for the verification to finish, or pause the torrent to stop it",
      });
    }
  }

  async function serial<Outcome>(
    entry: Entry,
    action: () => Outcome,
    options?: { allowHeld?: boolean; checkpoint?: boolean },
  ) {
    const busy = busyProblem(entry);
    if (busy) {
      return busy;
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
    if (entry.hold && !options?.allowHeld) {
      return heldProblem();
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

  async function recordingProblem(entries: Entry[]) {
    const recorded = await Promise.race([
      Promise.all(entries.map(({ recording }) => recording)),
      state.closing.promise,
      Bun.sleep(recordingTimeout),
    ]);
    if (!recorded) {
      return problem(409, { detail: recordingMessage });
    }
  }

  function heldProblem() {
    return problem(409, {
      detail:
        "An interrupted file operation is not finished for this torrent. Its details explain what to do.",
    });
  }

  function hold(entry: Entry, operationId: string, message: string, paths: string[]) {
    const { detail } = entry;
    entry.hold ??= { error: detail.error, operationIds: [], storageIssue: detail.storageIssue };
    entry.hold.operationIds = [...new Set([...entry.hold.operationIds, operationId])];
    detail.error = message;
    detail.storageIssue = {
      detectedAt: Date.now(),
      kind: "unfinished-operation",
      message,
      paths,
    };
    save(entry);
  }

  function release(entry: Entry, operationId: string) {
    if (!entry.hold?.operationIds.includes(operationId)) {
      return;
    }
    const { error, storageIssue } = entry.hold;
    const operationIds = entry.hold.operationIds.filter((id) => id !== operationId);
    if (operationIds.length > 0) {
      entry.hold = { error, operationIds, storageIssue };
    } else {
      entry.hold = undefined;
      entry.moveRetry = undefined;
      entry.detail.error = error;
      entry.detail.storageIssue = storageIssue;
    }
    save(entry);
  }

  function releaseAll(operationId: string) {
    for (const entry of state.entries.values()) {
      release(entry, operationId);
    }
  }

  async function settleJournal(
    operationId: string,
    finish: (
      unfinished: Map<Entry, Unsettled[]>,
    ) => Promise<ElysiaStatus<409, { detail: string }> | undefined>,
  ) {
    const previous = settling;
    const reserved = Promise.withResolvers<void>();
    settling = reserved.promise;
    using reservation = new DisposableStack();
    reservation.defer(() => reserved.resolve());
    await previous;
    const unfinished = new Map<Entry, Unsettled[]>();
    const settled = await Effect.runPromise(
      Effect.result(Effect.tryPromise({ catch: (cause) => cause, try: () => finish(unfinished) })),
    );
    if (
      Result.isFailure(settled) &&
      (settled.failure instanceof SQLiteError || settled.failure instanceof DrizzleQueryError)
    ) {
      throw settled.failure;
    }
    const refused = Result.isFailure(settled)
      ? problem(409, { detail: interruptedFileReasons.storage })
      : settled.success;
    if (Result.isFailure(settled) && state.closed) {
      return refused;
    }
    await Effect.runPromise(settledOrLogged(ctx.db));
    if (!refused) {
      releaseAll(operationId);
      await Effect.runPromise(settledOrLogged(ctx.db));
      return;
    }
    const { detail } = refused.response;
    logOperation("error", {
      component: "storage",
      context: { operationId },
      dataDir: engineOptions.dataDir,
      error: Result.isFailure(settled) ? settled.failure : detail,
      operation: "settle-journal",
    });
    for (const entry of state.entries.values()) {
      const unsettled = unfinished.get(entry);
      if (unsettled) {
        const reasons = new Set(unsettled.map(({ reason }) => reason));
        hold(
          entry,
          operationId,
          [...reasons].join(" "),
          unsettled.flatMap(({ paths }) => paths),
        );
      } else {
        release(entry, operationId);
      }
    }
    await Promise.all([...unfinished.keys()].map((entry) => stop(entry)));
    return refused;
  }

  function applyRuntimeOptions(entry: Entry) {
    const { torrent, detail } = entry;
    if (!torrent || ("destroyed" in torrent && torrent.destroyed)) {
      return;
    }
    const complete = detail.pieces > 0 && detail.verifiedPieces === detail.pieces;
    torrent.force(detail.forceStart);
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
    const written = entry.torrent.received > 0 || entry.reselected !== undefined;
    if (process.platform === "win32" && written) {
      entry.redate = closingFiles(entry);
    }
    entry.torrent.setPriorities(
      entry.detail.files.map((file) => file.priority),
      entry.detail.firstLastPriority,
    );
  }

  function markStorageIssue(entry: Entry, issue: TorrentStorageIssue) {
    logOperation("warn", {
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
    if (!entry.detail.storageIssue) {
      entry.provenBytes = entry.detail.files.map((file) => file.downloaded);
    }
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
    heldProblem,
    interruptVerifications,
    markStorageIssue,
    recordOpened,
    recordingProblem,
    selectFiles,
    serial,
    settleJournal,
    stop,
  };
}

export type TorrentTransfers = ReturnType<typeof torrentTransfers>;
