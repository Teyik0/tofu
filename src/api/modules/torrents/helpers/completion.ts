import { lstatSync, statfsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { and, eq } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { operationReceipts } from "../../../../db/schema";
import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, Entry } from "./entries";
import type { TorrentMoves } from "./moves";
import type { TorrentPersistence } from "./persistence";
import { localName } from "./projection";
import { storageRoot } from "./storage";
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

function existingFolder(path: string): string {
  return statSync(path, { throwIfNoEntry: false }) || dirname(path) === path
    ? path
    : existingFolder(dirname(path));
}

async function finalFolderProblem(entry: Entry, finalPath: string) {
  const folder = existingFolder(finalPath);
  const { dev } = statSync(folder);
  if (entry.finalRoot && dev !== entry.finalRoot.dev) {
    await storageRoot(finalPath, entry.finalRoot);
  }
  if (
    entry.detail.files.some((file) =>
      lstatSync(join(finalPath, file.path), { throwIfNoEntry: false }),
    )
  ) {
    return problem(409, {
      detail: "A file with the same name is already in the final folder. It was not overwritten.",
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
  const { db, options: engineOptions, state } = ctx;
  const { finishMoveJournal, moveCompleted } = parts.moves;
  const { save } = parts.persistence;
  const retries = new Map<Entry, { at: number; failures: number; finalPath: string }>();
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
    if (Date.now() - recoveredAt < recoveryIntervalMs || operationRunning()) {
      return;
    }
    recoveredAt = Date.now();
    const pending = db
      .select({ id: operationReceipts.id })
      .from(operationReceipts)
      .where(and(eq(operationReceipts.kind, "move"), eq(operationReceipts.status, "pending")))
      .all();
    for (const { id } of pending) {
      // biome-ignore lint/performance/noAwaitInLoops: Each interrupted move is reconciled on its own, so one unavailable drive does not block the others.
      await Effect.runPromise(
        Effect.ignore(
          Effect.tryPromise({ catch: (cause) => cause, try: () => finishMoveJournal(id) }),
        ),
      );
    }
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
    return yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => moveCompleted(entry, finalPath, controller.signal),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          state.completionMove = null;
        }),
      ),
    );
  });

  async function moveToFinalFolder(entry: Entry, finalPath: string) {
    const previous = retries.get(entry);
    const waiting = previous?.finalPath === finalPath ? previous : undefined;
    if (
      (waiting && Date.now() < waiting.at) ||
      Date.now() - (entry.lastReadAt ?? 0) < playbackPauseMs ||
      entry.detail.storageIssue
    ) {
      return;
    }
    const moved = await Effect.runPromise(Effect.result(relocate(entry, finalPath)));
    if (entry.detail.finalPath === null) {
      retries.delete(entry);
      return;
    }
    if (state.closed || state.networkOperation) {
      return;
    }
    const failures = (waiting?.failures ?? 0) + 1;
    retries.set(entry, {
      at: Date.now() + Math.min(2 ** (failures - 1), longestRetryMinutes) * 60_000,
      failures,
      finalPath,
    });
    if (Result.isFailure(moved)) {
      report("move", moved.failure, entry.detail.id);
    }
    entry.detail.moveError =
      Result.isSuccess(moved) && moved.success instanceof ElysiaStatus
        ? (moved.success.response.detail ?? "Unable to move files")
        : "The final folder is unavailable. Reconnect its drive or check its permissions.";
    save(entry);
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

  async function advance() {
    await finishPendingMoves();
    for (const entry of state.entries.values()) {
      const { finalPath } = entry.detail;
      if (state.closed || operationRunning()) {
        return;
      }
      if (
        entry.completion === "pending" ||
        (entry.completion === "announced" && finalPath === null) ||
        entry.moving ||
        entry.verifying
      ) {
        continue;
      }
      if (finalPath !== null && selectionComplete(entry)) {
        // biome-ignore lint/performance/noAwaitInLoops: Completed downloads move one at a time to keep disk and network usage low.
        await moveToFinalFolder(entry, finalPath);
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
