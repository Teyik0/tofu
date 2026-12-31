import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import parseTorrent from "parse-torrent";
import type * as v from "valibot";

import { logOperation } from "../../../lib/logger.plugin";
import type { queueActionSchema } from "../model";
import type { EngineContext, Entry } from "./entries";
import { downloadComplete, summarizeTorrent } from "./entries";
import { startedTransfersMax } from "./native";
import type { TorrentPersistence } from "./persistence";
import { alternateSpeedActive, queuedTransfers, seedingGoal, seedingStopReason } from "./policy";
import type { TorrentStart } from "./start";
import type { StorageInspection } from "./storage-inspection";
import { foreignFileMessage, foreignSelection } from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";

/** Queue admission, seeding limits and the session bandwidth schedule. */
export function torrentQueue(
  ctx: EngineContext,
  parts: {
    persistence: TorrentPersistence;
    start: TorrentStart;
    storage: StorageInspection;
    telemetry: EngineTelemetry;
    transfers: TorrentTransfers;
  },
) {
  const { db, settings: engineSettings, state } = ctx;
  const { get, save } = parts.persistence;
  const { attachTorrent, startableClient } = parts.start;
  const { inspectStorage } = parts.storage;
  const { changed } = parts.telemetry;
  const { markStorageIssue, selectFiles, serial, stop } = parts.transfers;

  /** Inspects the entry's storage, then attaches it to the native client. */
  async function startTorrent(entry: Entry, inTurn = false) {
    const client = startableClient();
    if (!client || entry.queued) {
      return;
    }
    await inspectStorage(entry);
    if (entry.detail.storageIssue || entry.torrent) {
      return;
    }
    const foreign = foreignSelection(entry);
    if (foreign[0]) {
      markStorageIssue(entry, {
        detectedAt: Date.now(),
        kind: "modified-files",
        message: foreignFileMessage(foreign[0].path),
        paths: foreign.map((file) => file.path),
      });
      return;
    }
    await attachTorrent(entry, client, { checking: false, inTurn });
    entry.requested = false;
  }

  function startAdmitted(entry: Entry) {
    return serial(entry, async () => {
      if (!(entry.paused || entry.queued || entry.detail.error || state.closed)) {
        await startTorrent(entry, !(entry.requested || entry.detail.forceStart));
      }
    });
  }

  function applyBandwidth(now: number) {
    if (!state.client) {
      return;
    }
    const active = alternateSpeedActive(engineSettings.alternateSpeed, now);
    const limits = active ? engineSettings.alternateSpeed : engineSettings;
    if (state.appliedDownloadLimit !== limits.downloadLimit) {
      state.client.setRateLimits({ downloadLimit: limits.downloadLimit });
      state.appliedDownloadLimit = limits.downloadLimit;
    }
    if (state.appliedUploadLimit !== limits.uploadLimit) {
      state.client.setRateLimits({ uploadLimit: limits.uploadLimit });
      state.appliedUploadLimit = limits.uploadLimit;
    }
    if (state.alternateActive !== active) {
      state.alternateActive = active;
      changed("state");
    }
  }

  /** Pauses completed torrents whose seeding limit was reached. */
  function stopReachedSeeding(entries: Entry[]) {
    for (const entry of entries) {
      const detail = summarizeTorrent(entry);
      if (downloadComplete(entry) && !entry.paused && !entry.queued && !detail.forceStart) {
        const goal = seedingGoal(detail, state.destinations, engineSettings);
        const reached = seedingStopReason(detail, goal);
        if (reached && (goal.action.value === "pause" || entry.torrent?.ready)) {
          entry.paused = true;
          detail.seedLimitReached = reached;
          save(entry);
        }
      }
    }
  }

  /** The transition an entry needs once its queue slot is known. */
  function transition(entry: Entry, queued: boolean) {
    if ((entry.paused || queued || entry.detail.error) && entry.torrent) {
      return "stop";
    }
    if (entry.paused || entry.detail.error || queued) {
      return null;
    }
    if (!entry.torrent) {
      return "start";
    }
    return entry.torrent.paused ? "resume" : null;
  }

  /** Marks queued entries and sorts the others by the transition they need. */
  function planTransitions(entries: Entry[]) {
    const queuedIds = queuedTransfers(
      entries.map((entry) => ({
        complete: downloadComplete(entry),
        eligible: !(entry.paused || entry.detail.error || entry.moving || entry.verifying),
        forceStart: entry.detail.forceStart,
        id: entry.detail.id,
      })),
      engineSettings.queue,
      startedTransfersMax,
    );
    const stopping: Entry[] = [];
    const starting: Entry[] = [];
    const resuming: Entry[] = [];
    for (const entry of entries) {
      if (entry.moving || entry.verifying || entry.hold) {
        continue;
      }
      const queued = queuedIds.has(entry.detail.id);
      if (entry.queued !== queued) {
        entry.queued = queued;
        state.dirtyEntries.add(entry);
        changed("state");
      }
      const next = transition(entry, queued);
      if (next === "stop") {
        stopping.push(entry);
      } else if (next === "start") {
        starting.push(entry);
      } else if (next === "resume") {
        resuming.push(entry);
      }
    }
    return { resuming, starting, stopping };
  }

  async function resumeTorrent(entry: Entry) {
    const parsed = await parseTorrent(entry.source);
    const { torrent } = entry;
    if (
      !torrent ||
      entry.paused ||
      entry.queued ||
      entry.detail.error ||
      state.closed ||
      state.networkError ||
      state.networkOperation
    ) {
      return;
    }
    selectFiles(entry);
    torrent.resume();
    for (const peer of parsed.peerAddresses ?? []) {
      torrent.addPeer(peer);
    }
    await torrent.reannounce();
  }

  async function settleTransition<Value>(entry: Entry, run: () => Promise<Value>) {
    const { id } = entry.detail;
    if (entry.verifying) {
      return { id, result: undefined };
    }
    const settled = await Effect.runPromise(
      Effect.result(Effect.tryPromise({ catch: (cause) => cause, try: run })),
    );
    if (Result.isSuccess(settled)) {
      return { id, result: settled.success };
    }
    logOperation("error", {
      component: "torrent-queue",
      context: { torrentId: id },
      error: settled.failure,
      operation: "transition",
    });
    return {
      id,
      result: problem(500, { detail: "The engine could not start or stop this torrent" }),
    };
  }

  async function runReconciliation() {
    const previous = state.queueOperation;
    const reserved = Promise.withResolvers<void>();
    state.queueOperation = reserved.promise;
    using completion = new DisposableStack();
    completion.defer(() => {
      if (state.queueOperation === reserved.promise) {
        state.queueOperation = null;
      }
      reserved.resolve();
    });
    await previous;
    waitingReconciliation = null;
    if (state.reuseTransition || state.closed) {
      return [];
    }
    const entries = [...state.entries.values()].sort(
      (a, b) => a.detail.queuePosition - b.detail.queuePosition,
    );
    stopReachedSeeding(entries);
    const { resuming, starting, stopping } = planTransitions(entries);
    // Queue transitions persist through the checkpoint transaction, which handles a full database.
    const stopped = await Promise.all(
      stopping.map((entry) =>
        settleTransition(entry, () => serial(entry, () => stop(entry), { checkpoint: true })),
      ),
    );
    const started = await Promise.all([
      ...starting.map((entry) => settleTransition(entry, () => startAdmitted(entry))),
      ...resuming.map((entry) =>
        settleTransition(entry, () => serial(entry, () => resumeTorrent(entry))),
      ),
    ]);
    return [...stopped, ...started].flatMap(({ id, result }) =>
      result instanceof ElysiaStatus ? [{ failure: result, id }] : [],
    );
  }

  let waitingReconciliation: ReturnType<typeof runReconciliation> | null = null;

  async function reconcileQueue(id?: string) {
    if (state.reuseTransition || state.networkOperation || state.networkError || !state.client) {
      return;
    }
    waitingReconciliation ??= runReconciliation();
    const failures = await waitingReconciliation;
    return failures.find((item) => id === undefined || item.id === id)?.failure;
  }

  async function moveQueue(
    id: string,
    position: v.InferOutput<typeof queueActionSchema>["position"],
  ) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const entries = [...state.entries.values()].sort(
      (a, b) => a.detail.queuePosition - b.detail.queuePosition,
    );
    const index = entries.indexOf(entry);
    const next = {
      bottom: entries.length - 1,
      down: Math.min(entries.length - 1, index + 1),
      top: 0,
      up: Math.max(0, index - 1),
    }[position];
    entries.splice(index, 1);
    entries.splice(next, 0, entry);
    db.transaction((tx) => {
      entries.forEach((item, order) => {
        item.detail.queuePosition = order;
        save(item, tx);
      });
    });
    changed("state");
    const reconciled = await reconcileQueue(id);
    if (reconciled instanceof ElysiaStatus) {
      return reconciled;
    }
    return { ok: true };
  }

  return { applyBandwidth, moveQueue, reconcileQueue, startAdmitted, startTorrent };
}

export type TorrentQueue = ReturnType<typeof torrentQueue>;
