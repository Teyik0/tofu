import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import type * as v from "valibot";

import { automationDecisions, automationRules, operationReceipts } from "../../../../db/schema";
import { logOperation } from "../../../lib/logger.plugin";
import type { seedingPreviewSchema } from "../model";
import type { TorrentControls } from "./controls";
import type { EngineContext, Entry } from "./entries";
import { downloadComplete, summarizeTorrent } from "./entries";
import { identityKey } from "./file-identity";
import type { TorrentMoves } from "./moves";
import type { SeedingGoal, SeedingSettings } from "./policy";
import { seedingGoal, seedingStopReason } from "./policy";
import { localName } from "./projection";
import type { LimitRemoval } from "./types";

const receiptKind = "limit-removal";
const keptReceipts = 50;
const sweepEvery = 5000;
const retryAfter = 60_000;

export function seedingRules(
  ctx: EngineContext,
  parts: { controls: TorrentControls; moves: TorrentMoves },
) {
  const { db, options, settings: engineSettings, state } = ctx;
  let sweeping = false;
  let lastSweep = 0;

  function plannedRules(change: v.InferOutput<typeof seedingPreviewSchema>) {
    const destinations = new Map(state.destinations);
    let settings: SeedingSettings = engineSettings;
    let detailOf = ({ detail }: Entry) => detail;
    if (change.change === "settings") {
      settings = {
        seeding: change.seeding ?? engineSettings.seeding,
        trackerSeeding: change.trackerSeeding ?? engineSettings.trackerSeeding,
      };
    } else if (change.change === "category") {
      const destination = destinations.get(change.id);
      if (!destination) {
        return problem(404, { detail: "Tab not found" });
      }
      destinations.set(change.id, { ...destination, seeding: change.seeding });
    } else if (change.change === "delete-category") {
      const removal = parts.moves.destinationRemoval(change.id);
      if (removal instanceof ElysiaStatus) {
        return removal;
      }
      destinations.delete(removal.removed);
      if (change.id === "default") {
        destinations.set("default", { ...removal.successor, id: "default" });
      }
      const details = new Map(removal.changes.map(({ detail, entry }) => [entry, detail]));
      detailOf = (entry) => details.get(entry) ?? entry.detail;
    } else {
      const { categoryId } = change;
      const ids = new Set(change.ids);
      detailOf = ({ detail }) =>
        ids.has(detail.id)
          ? {
              ...detail,
              categoryId,
              destinationId: detail.autoManaged ? (categoryId ?? "default") : detail.destinationId,
            }
          : detail;
    }
    return { destinations, detailOf, settings };
  }

  function sharedFiles() {
    const known = new Set<string>();
    const shared = new Set<string>();
    for (const { storageFiles } of state.entries.values()) {
      for (const key of new Set(storageFiles.map(identityKey))) {
        (known.has(key) ? shared : known).add(key);
      }
    }
    return ({ storageFiles }: Entry) => storageFiles.some((file) => shared.has(identityKey(file)));
  }

  function removable({ detail, paused }: Entry) {
    const blocked = detail.error || detail.storageIssue;
    return !blocked && (!paused || detail.seedLimitReached !== null);
  }

  function plannedStop(entry: Entry, detail: Entry["detail"], goal: SeedingGoal) {
    const seeding = downloadComplete(entry) && !detail.forceStart;
    if (!seeding || seedingStopReason(detail, goal) === null) {
      return null;
    }
    const stops =
      goal.action.value === "remove" ? removable(entry) : !(entry.paused || entry.queued);
    return stops ? goal.action.value : null;
  }

  function preview(change: v.InferOutput<typeof seedingPreviewSchema>) {
    const planned = plannedRules(change);
    if (planned instanceof ElysiaStatus) {
      return planned;
    }
    const category = change.change === "category" ? change.id : null;
    const count = { listedElsewhere: 0, pause: 0, remove: 0 };
    const shares = sharedFiles();
    for (const entry of state.entries.values()) {
      summarizeTorrent(entry);
      const detail = planned.detailOf(entry);
      if (category !== null && (detail.categoryId ?? detail.destinationId) !== category) {
        continue;
      }
      const stop = plannedStop(
        entry,
        detail,
        seedingGoal(detail, planned.destinations, planned.settings),
      );
      if (stop === null || (stop === "remove" && shares(entry))) {
        continue;
      }
      count[stop] += 1;
      if (category !== null && detail.destinationId !== category) {
        count.listedElsewhere += 1;
      }
    }
    return count;
  }

  function dueRemoval(entry: Entry): Pick<LimitRemoval, "reason" | "rule"> | null {
    const { completion, detail, hold, locating, moving, paused, verifying } = entry;
    const unchecked = entry.awaitingVerification || entry.imported?.checked === false;
    const busy = hold || locating || moving || verifying || unchecked || detail.finalPath !== null;
    if (
      busy ||
      !paused ||
      detail.seedLimitReached === null ||
      detail.forceStart ||
      detail.error ||
      detail.storageIssue ||
      completion === "reached" ||
      !downloadComplete(entry) ||
      state.entries.get(detail.id) !== entry
    ) {
      return null;
    }
    const goal = seedingGoal(detail, state.destinations, engineSettings);
    const reason = seedingStopReason(detail, goal);
    if (goal.action.value !== "remove" || reason === null) {
      return null;
    }
    const limit = { inactive: goal.inactiveMinutes, ratio: goal.ratio, time: goal.minutes }[reason];
    return { reason, rule: { from: limit.from, name: limit.name } };
  }

  function replacesAnother(id: string) {
    const { value } = automationDecisions;
    return (
      db
        .select({ id: automationDecisions.id })
        .from(automationDecisions)
        .innerJoin(
          automationRules,
          eq(automationRules.id, sql`json_extract(${value}, '$.automationId')`),
        )
        .where(
          and(
            eq(sql`json_extract(${value}, '$.torrentId')`, id),
            eq(sql`json_extract(${value}, '$.status')`, "added"),
            sql`json_extract(${value}, '$.supersedes.torrentId') IS NOT NULL`,
          ),
        )
        .get() !== undefined
    );
  }

  function record(removal: LimitRemoval) {
    db.insert(operationReceipts)
      .values({
        completedAt: removal.removedAt,
        createdAt: removal.removedAt,
        id: `${receiptKind}:${crypto.randomUUID()}`,
        kind: receiptKind,
        result: JSON.stringify(removal),
        status: "done",
        target: removal.id,
      })
      .run();
    const kept = db
      .select({ id: operationReceipts.id })
      .from(operationReceipts)
      .where(eq(operationReceipts.kind, receiptKind))
      .orderBy(desc(operationReceipts.createdAt))
      .limit(keptReceipts);
    db.delete(operationReceipts)
      .where(and(eq(operationReceipts.kind, receiptKind), notInArray(operationReceipts.id, kept)))
      .run();
    logOperation("info", {
      component: "seeding-limits",
      context: removal,
      dataDir: options.dataDir,
      operation: "remove",
    });
  }

  function recentRemovals(): LimitRemoval[] {
    return db
      .select({ result: operationReceipts.result })
      .from(operationReceipts)
      .where(eq(operationReceipts.kind, receiptKind))
      .orderBy(desc(operationReceipts.createdAt))
      .limit(keptReceipts)
      .all()
      .map(({ result }) => JSON.parse(result ?? "{}"));
  }

  async function removeDue(entry: Entry, shares: ReturnType<typeof sharedFiles>) {
    const due = dueRemoval(entry);
    if (!due) {
      return null;
    }
    if (replacesAnother(entry.detail.id)) {
      return null;
    }
    if (shares(entry)) {
      entry.removalRetryAt = Date.now() + retryAfter;
      return null;
    }
    const { files, id, name, savePath } = entry.detail;
    const removed = await parts.controls.remove(
      id,
      false,
      undefined,
      () => dueRemoval(entry) !== null && !replacesAnother(id),
    );
    if (removed instanceof ElysiaStatus) {
      entry.removalRetryAt = Date.now() + retryAfter;
      return null;
    }
    const removal = {
      ...due,
      folder: savePath,
      id,
      name: localName(files, name),
      removedAt: Date.now(),
    };
    record(removal);
    return removal;
  }

  async function sweep(entries: Entry[]) {
    const removals: LimitRemoval[] = [];
    const shares = sharedFiles();
    for (const entry of entries) {
      if (state.closed || state.reuseTransition || state.destinationOperation) {
        break;
      }
      // biome-ignore lint/performance/noAwaitInLoops: The library can change during each removal, so the next one checks it again.
      const removal = await removeDue(entry, shares);
      if (removal) {
        removals.push(removal);
      }
    }
    if (removals.length > 0) {
      state.removalListener?.(removals);
    }
  }

  function manageRemovals(at: number) {
    if (sweeping || !state.ready || at - lastSweep < sweepEvery) {
      return;
    }
    lastSweep = at;
    const entries = [...state.entries.values()].filter(
      (entry) => (entry.removalRetryAt ?? 0) <= at && dueRemoval(entry) !== null,
    );
    if (entries.length === 0) {
      return;
    }
    sweeping = true;
    const run = async () => {
      using finished = new DisposableStack();
      finished.defer(() => {
        sweeping = false;
      });
      const swept = await Effect.runPromise(
        Effect.result(Effect.tryPromise({ catch: (cause) => cause, try: () => sweep(entries) })),
      );
      if (Result.isFailure(swept)) {
        logOperation("error", {
          component: "seeding-limits",
          dataDir: options.dataDir,
          error: swept.failure,
          operation: "remove",
        });
      }
    };
    void run();
  }

  return { manageRemovals, preview, recentRemovals };
}
