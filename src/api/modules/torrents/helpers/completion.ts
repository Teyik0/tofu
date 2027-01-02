import { lstatSync, statfsSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { Effect, Result } from "effect";
import { problem } from "elysia";

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import type { TorrentMoves } from "./moves";
import type { TorrentPersistence } from "./persistence";
import { localName } from "./projection";
import { storageRoot } from "./storage";
import { enginePartsFiles, entryPartsPath, movesPartsFile } from "./storage-paths";
import { recordingMessage, recordingTimeout } from "./transfers";
import type { TorrentCompletion } from "./types";

const playbackPauseMs = 120_000;
const recoveryIntervalMs = 60_000;
const longestRetryMinutes = 10;

function selectedFiles(entry: Entry) {
  return entry.detail.files.filter((file) => file.priority !== "skip");
}

function selectionComplete(entry: Entry) {
  const selected = selectedFiles(entry);
  return selected.length > 0 && selected.every((file) => file.progress === 1);
}

function moveDue({ lastReadAt, moveRetry }: Entry, finalPath: string) {
  return (
    !(moveRetry?.finalPath === finalPath && Date.now() < moveRetry.at) &&
    Date.now() - (lastReadAt ?? 0) >= playbackPauseMs
  );
}

function existingFolder(path: string): string {
  return statSync(path, { throwIfNoEntry: false }) || dirname(path) === path
    ? path
    : existingFolder(dirname(path));
}

async function finalFolderProblem(entry: Entry, finalPath: string) {
  if (entry.detail.finalPath !== finalPath) {
    return problem(409, { detail: "The final folder changed." });
  }
  const folder = existingFolder(finalPath);
  const { dev } = statSync(folder);
  const linked = lstatSync(finalPath, { throwIfNoEntry: false })?.isSymbolicLink();
  if (entry.finalRoot && (linked || dev !== entry.finalRoot.dev)) {
    await storageRoot(finalPath, entry.finalRoot);
  }
  const { files, id, savePath } = entry.detail;
  const ownParts = await enginePartsFiles(
    savePath,
    id,
    files.map((file) => file.path),
  );
  const partsPath = movesPartsFile(entry, ownParts) && entryPartsPath(entry, finalPath);
  const occupied = [
    ...files.map((file) => join(finalPath, file.path)),
    ...(partsPath ? [partsPath] : []),
  ].find((path) => lstatSync(path, { throwIfNoEntry: false }));
  if (occupied) {
    return problem(409, {
      detail: `${basename(occupied)} is already in the final folder. It was not overwritten.`,
    });
  }
  const disk = statfsSync(folder);
  const required = selectedFiles(entry).reduce((sum, file) => sum + file.length, 0);
  if (dev !== entry.storageRoot?.dev && disk.bavail * disk.bsize < required) {
    return problem(409, { detail: "Not enough space in the final folder." });
  }
}

export function torrentCompletion(
  ctx: EngineContext,
  parts: { moves: TorrentMoves; persistence: TorrentPersistence },
) {
  const { options: engineOptions, state } = ctx;
  const { moveCompleted, retryUnavailableMoves } = parts.moves;
  const { save } = parts.persistence;
  let recoveredAt = Date.now();

  function report(operation: string, error: unknown, torrentId?: string) {
    logOperation("error", {
      component: "torrent-completion",
      context: { torrentId },
      dataDir: engineOptions.dataDir,
      error,
      operation,
    });
  }

  function operationRunning() {
    return (
      state.destinationOperation !== null ||
      state.networkOperation !== null ||
      state.reuseTransition !== null
    );
  }

  async function finishPendingMoves() {
    if (
      Date.now() - recoveredAt < recoveryIntervalMs ||
      operationRunning() ||
      state.recovery !== null
    ) {
      return;
    }
    recoveredAt = Date.now();
    await retryUnavailableMoves();
  }

  const relocate = Effect.fn("TorrentCompletion.relocate")(function* (
    entry: Entry,
    finalPath: string,
  ) {
    const refused = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => finalFolderProblem(entry, finalPath),
    });
    if (refused) {
      return refused;
    }
    const controller = new AbortController();
    state.completionMove = controller;
    let postponed = false;
    const postpone = () => {
      postponed = true;
    };
    const moved = yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () =>
        moveCompleted(entry, finalPath, {
          postpone,
          ready: async () => {
            if (selectionComplete(entry) && !entry.recording) {
              return await finalFolderProblem(entry, finalPath);
            }
            postpone();
            return problem(409, { detail: "The selected files are not complete yet." });
          },
          signal: controller.signal,
        }),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          state.completionMove = null;
        }),
      ),
    );
    return postponed ? undefined : moved;
  });

  function postponeMove(entry: Entry, finalPath: string, reason: string) {
    const { moveRetry } = entry;
    const failures = (moveRetry?.finalPath === finalPath ? moveRetry.failures : 0) + 1;
    entry.moveRetry = {
      at: Date.now() + Math.min(2 ** (failures - 1), longestRetryMinutes) * 60_000,
      failures,
      finalPath,
    };
    entry.detail.moveError = reason;
    save(entry);
  }

  async function moveToFinalFolder(entry: Entry, finalPath: string) {
    if (entry.recording || entry.detail.storageIssue || !moveDue(entry, finalPath)) {
      return;
    }
    const moved = await Effect.runPromise(Effect.result(relocate(entry, finalPath)));
    if (entry.detail.finalPath !== finalPath || state.entries.get(entry.detail.id) !== entry) {
      entry.moveRetry = undefined;
      return;
    }
    const refused = Result.isSuccess(moved) ? moved.success : null;
    if (state.closed || state.networkOperation || refused === undefined) {
      return;
    }
    if (Result.isFailure(moved)) {
      report("move", moved.failure, entry.detail.id);
    }
    postponeMove(
      entry,
      finalPath,
      refused
        ? (refused.response.detail ?? "Unable to move files")
        : "The final folder is unavailable. Reconnect its drive or check its permissions.",
    );
  }

  function waitsForRecord(entry: Entry) {
    if (entry.recordingAt === undefined || entry.detail.finalPath === null) {
      return false;
    }
    const waiting = Date.now() - entry.recordingAt < recordingTimeout;
    if (!waiting && entry.detail.moveError !== recordingMessage) {
      entry.detail.moveError = recordingMessage;
      save(entry);
    }
    return waiting;
  }

  function completionOf(entry: Entry): TorrentCompletion {
    const { detail } = entry;
    const files = selectedFiles(entry);
    return {
      category: state.destinations.get(detail.categoryId ?? detail.destinationId)?.name ?? null,
      completedAt: detail.completedAt ?? Date.now(),
      contentPath: join(detail.savePath, localName(detail.files, detail.name)),
      files: files.length,
      infoHash: detail.id,
      name: detail.name,
      pendingMoveTo: detail.finalPath,
      savePath: detail.savePath,
      size: files.reduce((sum, file) => sum + file.length, 0),
      tags: detail.tags,
    };
  }

  function announce(entry: Entry) {
    entry.completion = "announced";
    const saved = Effect.runSync(
      Effect.result(Effect.try({ catch: (cause) => cause, try: () => save(entry) })),
    );
    if (Result.isFailure(saved)) {
      entry.completion = "reached";
      report("save", saved.failure, entry.detail.id);
      return;
    }
    state.completionListener?.(completionOf(entry));
  }

  function idle(entry: Entry) {
    const { completion, detail, moving, torrent, verifying } = entry;
    return (
      completion === "pending" ||
      (completion === "announced" && detail.finalPath === null) ||
      moving ||
      verifying ||
      (torrent !== null && !torrent.ready) ||
      waitsForRecord(entry)
    );
  }

  async function advance() {
    await finishPendingMoves();
    for (const entry of state.entries.values()) {
      const { finalPath } = entry.detail;
      if (state.closed || operationRunning()) {
        return;
      }
      if (idle(entry)) {
        continue;
      }
      if (finalPath !== null && selectionComplete(entry)) {
        // biome-ignore lint/performance/noAwaitInLoops: Completed downloads move one at a time to keep disk and network usage low.
        await moveToFinalFolder(entry, finalPath);
      }
      if (state.closed) {
        return;
      }
      if (entry.completion === "reached" && state.entries.get(entry.detail.id) === entry) {
        announce(entry);
      }
    }
  }

  function manageCompletions() {
    if (!(state.ready && state.completionListener) || state.completionOperation || state.closed) {
      return;
    }
    const operation = async () => {
      using completion = new DisposableStack();
      completion.defer(() => {
        state.completionOperation = null;
      });
      const advanced = await Effect.runPromise(
        Effect.result(Effect.tryPromise({ catch: (cause) => cause, try: advance })),
      );
      if (Result.isFailure(advanced)) {
        report("advance", advanced.failure);
      }
    };
    state.completionOperation = operation();
  }

  return { manageCompletions };
}
