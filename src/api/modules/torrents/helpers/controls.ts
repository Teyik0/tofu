import { rm } from "node:fs/promises";

import { and, eq, inArray } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import parseTorrent, { toMagnetURI } from "parse-torrent";
import * as v from "valibot";

import { operationReceipts, torrentRecords } from "../../../../db/schema";
import { settled, settledOrLogged } from "../../../lib/db";
import type { torrentOptionsSchema } from "../model";
import { torrentOrganizationSchema } from "../model";
import type { EngineContext, Entry } from "./entries";
import { buildDetail, trackerStats, trackerUrls } from "./entries";
import type { TorrentMoves } from "./moves";
import type { TorrentPersistence } from "./persistence";
import { torrentLabel } from "./projection";
import type { TorrentQueue } from "./queue";
import { pruneRenameDirectories } from "./renames";
import type { TorrentStart } from "./start";
import { watchTrackers } from "./stats";
import { storageRoot } from "./storage";
import type { StorageInspection } from "./storage-inspection";
import type { FileEvidence, StoragePaths, StorageReservations } from "./storage-paths";
import {
  acceptLateShareDates,
  changedFileMessage,
  changedSince,
  claimFiles,
  deletionEvidence,
  enginePartsFiles,
  foreignFile,
  foreignFileMessage,
  foreignSelection,
  hasOwnFolder,
  parentDirectories,
  recordedAbsent,
  recordedFiles,
  rememberChange,
  sameFileKeys,
  storagePath,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";
import type { FilePriority, FileStats } from "./types";

function changeAdvice({ storageIssue }: Entry["detail"], { priority }: FileStats) {
  if (storageIssue) {
    return "Repair the download to replace it, or remove the torrent and keep its files.";
  }
  return priority === "skip"
    ? "Move it to another folder, or remove the torrent and keep its files."
    : "Verify the torrent and try again, or remove it and keep its files.";
}

function deletionDoubt(
  detail: Entry["detail"],
  file: FileStats,
  { evidence, other }: { evidence: FileEvidence; other: Entry | undefined },
) {
  if (other) {
    return `The file ${file.path} may belong to another torrent: ${torrentLabel(other.detail)}. Remove that torrent and keep its files, or remove this one and keep its files.`;
  }
  if (evidence === "unreadable") {
    return `The file ${file.path} cannot be read. Restore access to it, or remove the torrent and keep its files.`;
  }
  return evidence === "changed"
    ? `The file ${file.path} changed since this torrent used it. ${changeAdvice(detail, file)}`
    : null;
}

async function removeEngineLeftovers({ files: listed, id, savePath }: Entry["detail"]) {
  const files = listed.map(({ path }) => path);
  const leftovers = await enginePartsFiles(savePath, id, files);
  await Promise.all(leftovers.map((path) => rm(path, { force: true })));
  await Effect.runPromise(pruneRenameDirectories(parentDirectories(savePath, files, false)));
}

/** Per-torrent commands: pause, resume, options, priorities, trackers, peers and removal. */
export function torrentControls(
  ctx: EngineContext,
  parts: {
    moves: TorrentMoves;
    paths: StoragePaths;
    persistence: TorrentPersistence;
    queue: TorrentQueue;
    start: TorrentStart;
    storage: StorageInspection;
    telemetry: EngineTelemetry;
    transfers: TorrentTransfers;
  },
) {
  const { db, settings: engineSettings, state } = ctx;
  const { get, save } = parts.persistence;
  const { releaseJournal, storageReservations } = parts.paths;
  const { dropStagedCopies, journalEntries } = parts.moves;
  const { reconcileQueue, startTorrent } = parts.queue;
  const { recordFinished } = parts.start;
  const { inspectStorage } = parts.storage;
  const { changed } = parts.telemetry;
  const { applyRuntimeOptions, heldProblem, recordOpened, selectFiles, serial, stop } =
    parts.transfers;

  async function pause(id: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    entry.verifying?.abort();
    const paused = await serial(
      entry,
      async () => {
        entry.paused = true;
        entry.detail.forceStart = false;
        entry.detail.seedLimitReached = null;
        await stop(entry);
      },
      { allowHeld: true },
    );
    if (paused instanceof ElysiaStatus) {
      return paused;
    }
    const reconciled = await reconcileQueue(id);
    if (reconciled instanceof ElysiaStatus) {
      return reconciled;
    }
    return { ok: true };
  }

  async function resume(id: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const resumed = await serial(entry, async () => {
      await inspectStorage(entry);
      if (entry.detail.storageIssue) {
        return problem(409, {
          detail: "Resolve the storage problem or repair the download before resuming",
        });
      }
      const [foreign] = foreignSelection(entry);
      if (foreign) {
        return problem(409, { detail: foreignFileMessage(foreign.path) });
      }
      if (entry.imported) {
        entry.imported = entry.imported.checked ? undefined : { checked: false, running: false };
      }
      entry.paused = false;
      entry.requested = !entry.torrent;
      if (entry.torrent) {
        state.client?.checkFirst(entry.torrent);
      }
      entry.detail.error = null;
      entry.detail.seedLimitReached = null;
    });
    if (resumed instanceof ElysiaStatus) {
      return resumed;
    }
    const reconciled = await reconcileQueue(id);
    if (reconciled instanceof ElysiaStatus) {
      return reconciled;
    }
    return { ok: true };
  }

  async function applyOptions(entry: Entry, input: v.InferOutput<typeof torrentOptionsSchema>) {
    if (input.superSeeding === true) {
      await inspectStorage(entry);
      const current = buildDetail(entry);
      if (
        current.storageIssue ||
        current.pieces === 0 ||
        current.verifiedPieces !== current.pieces
      ) {
        return problem(409, {
          detail: "Verify and complete every piece before enabling super seeding",
        });
      }
    }
    if (input.forceStart === true && entry.detail.storageIssue) {
      return problem(409, {
        detail: "Resolve the storage problem before forcing this torrent to start",
      });
    }
    if (input.forceStart === true) {
      entry.paused = false;
      entry.detail.seedLimitReached = null;
    }
    Object.assign(entry.detail, input);
    applyRuntimeOptions(entry);
    if (input.firstLastPriority !== undefined) {
      selectFiles(entry);
    }
    return { ok: true };
  }

  async function updateOptions(id: string, input: v.InferOutput<typeof torrentOptionsSchema>) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const updated = await serial(entry, () => applyOptions(entry, input));
    if (updated instanceof ElysiaStatus) {
      return updated;
    }
    const reconciled = await reconcileQueue(id);
    if (reconciled instanceof ElysiaStatus) {
      return reconciled;
    }
    return { ok: true };
  }

  async function editTags(id: string, input: { add: string[]; remove: string[] }) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const edited = await serial(entry, () => {
      const kept = entry.detail.tags.filter((tag) => !input.remove.includes(tag));
      const tags = [...new Set([...kept, ...input.add])];
      if (!v.is(torrentOrganizationSchema.entries.tags, tags)) {
        return problem(409, { detail: "A torrent can have at most 64 tags" });
      }
      entry.detail.tags = tags;
    });
    if (edited instanceof ElysiaStatus) {
      return edited;
    }
    return { ok: true };
  }

  async function tickFile(entry: Entry, ticked: FileStats, priority: FilePriority) {
    await rememberChange(entry, ticked);
    const file = entry.detail.files[ticked.index] ?? ticked;
    const lost = recordedAbsent(entry, recordedFiles(entry).get(file.path));
    const running = entry.torrent !== null;
    claimFiles(entry, ({ index }) => index === file.index);
    entry.storageFiles = entry.storageFiles.filter(({ path }) => path !== file.path);
    entry.reselected = new Map(entry.reselected).set(file.path, Date.now());
    file.priority = priority;
    if (!lost) {
      selectFiles(entry);
      return;
    }
    await stop(entry);
    entry.detail.files = entry.detail.files.map((current) =>
      current.index === file.index ? { ...current, downloaded: 0, progress: 0 } : current,
    );
    if (running && !entry.paused) {
      await startTorrent(entry);
    }
  }

  function tickProblem(entry: Entry, file: FileStats) {
    if (foreignFile(entry, file)) {
      return problem(409, { detail: foreignFileMessage(file.path) });
    }
    return changedSince(entry, recordedFiles(entry).get(file.path))
      ? problem(409, { detail: changedFileMessage(file.path) })
      : null;
  }

  async function setFilePriority(id: string, index: number, priority: FilePriority) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const prioritized = await serial(entry, async () => {
      const file = buildDetail(entry).files[index];
      if (!file) {
        return problem(404, { detail: "File not found" });
      }
      recordOpened(entry);
      const ticked = file.priority === "skip" && priority !== "skip";
      const refused = ticked ? tickProblem(entry, file) : null;
      if (refused) {
        return refused;
      }
      if (ticked) {
        await tickFile(entry, file, priority);
        return;
      }
      if (priority === "skip" && file.priority !== "skip") {
        entry.reselected = new Map(entry.reselected).set(file.path, Date.now());
      }
      file.priority = priority;
      selectFiles(entry);
    });
    if (prioritized instanceof ElysiaStatus) {
      return prioritized;
    }
    return { ok: true };
  }

  async function replaceTrackers(id: string, urls: string[]) {
    const valid = trackerUrls(urls);
    if (valid instanceof ElysiaStatus) {
      return valid;
    }
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const replaced = await serial(entry, async () => {
      const parsed = await parseTorrent(entry.source);
      parsed.announce = valid;
      entry.source = toMagnetURI(parsed);
      entry.detail.magnet = entry.source;
      const { torrent } = entry;
      if (torrent && !torrent.destroyed) {
        // Swap trackers on the live handle so the transfer keeps running.
        torrent.replaceTrackers(valid);
        entry.unwatch?.();
        entry.detail.trackers = valid.map(trackerStats);
        entry.unwatch = watchTrackers(torrent, entry.detail.trackers);
        return;
      }
      await stop(entry);
      entry.detail.trackers = valid.map(trackerStats);
      entry.detail.error = entry.detail.storageIssue?.message ?? null;
      if (!entry.paused) {
        await startTorrent(entry);
      }
    });
    if (replaced instanceof ElysiaStatus) {
      return replaced;
    }
    return { ok: true };
  }

  async function addPeer(id: string, peer: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    if (!(entry.torrent || entry.paused)) {
      // The engine attaches a starting torrent when its queued start completes.
      await serial(entry, () => undefined);
    }
    if (!entry.torrent || entry.paused) {
      return problem(409, { detail: "Resume the torrent before adding a peer" });
    }
    if (
      // biome-ignore lint/suspicious/noUnnecessaryConditions: Native callbacks change this field after construction.
      entry.torrent.ready &&
      entry.torrent.done &&
      engineSettings.seedingConnectionMode === "incoming-only"
    ) {
      return problem(409, {
        detail:
          "Switch seeding connections to Balanced before adding an outgoing peer to a completed torrent",
      });
    }
    const address = URL.parse(`tcp://${peer}`);
    if (!(address?.hostname && address.port) || Number(address.port) < 1) {
      return problem(400, { detail: "Invalid address, use IP:port" });
    }
    if (!entry.torrent.addPeer(peer, "manual")) {
      return problem(400, { detail: "This peer is invalid or already connected" });
    }
    const parsed = await parseTorrent(entry.source);
    parsed.peerAddresses = [...new Set([...(parsed.peerAddresses ?? []), peer])];
    entry.source = toMagnetURI(parsed);
    entry.detail.magnet = entry.source;
    save(entry);
    return { ok: true };
  }

  async function reannounce(id: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    if (!entry.torrent || entry.paused) {
      return problem(409, { detail: "Resume the torrent before refreshing its trackers" });
    }
    if (!(await entry.torrent.reannounce())) {
      return problem(409, { detail: "The tracker connection is not ready yet" });
    }
    for (const row of entry.detail.trackers) {
      row.status = "announcing";
    }
    changed("state");
    return { ok: true };
  }

  /** A conflicting or completed receipt for a keyed removal, checked before any change. */
  function removalReceipt(id: string, deleteFiles: boolean, operationKey: string) {
    const receipt = db
      .select()
      .from(operationReceipts)
      .where(eq(operationReceipts.id, operationKey))
      .get();
    if (
      receipt &&
      (receipt.target !== id || JSON.parse(receipt.result ?? "{}").deleteFiles !== deleteFiles)
    ) {
      return problem(409, {
        detail: "This operation key was used for different removal options",
      });
    }
    if (receipt?.status === "done") {
      return { ok: true };
    }
  }

  function beginRemoval({ detail }: Entry, deleteFiles: boolean, operationKey: string) {
    const pending = {
      completedAt: null,
      createdAt: Date.now(),
      result: JSON.stringify({ addedAt: detail.addedAt, deleteFiles }),
      status: "pending" as const,
    };
    db.insert(operationReceipts)
      .values({ ...pending, id: operationKey, kind: "remove", target: detail.id })
      .onConflictDoUpdate({ set: pending, target: operationReceipts.id })
      .run();
  }

  function failPendingRemoval(operationKey: string) {
    db.update(operationReceipts)
      .set({ completedAt: Date.now(), status: "failed" })
      .where(and(eq(operationReceipts.id, operationKey), eq(operationReceipts.status, "pending")))
      .run();
  }

  function deletableFiles(entry: Entry, shared: StorageReservations) {
    const { files, savePath } = entry.detail;
    const paths: { path: string; shared: boolean }[] = [];
    const recorded = recordedFiles(entry);
    const keysOf = sameFileKeys(shared);
    for (const file of files) {
      const key = shared.key(savePath, file.path);
      if (key instanceof ElysiaStatus) {
        return key;
      }
      const path = storagePath(savePath, file.path);
      if (path instanceof ElysiaStatus) {
        return path;
      }
      const evidence = deletionEvidence(entry, file, recorded.get(file.path), path);
      if (evidence === "none") {
        continue;
      }
      const keys = keysOf(key);
      const kept = keys.some((held) => shared.has(held));
      const other = keys.map((held) => shared.unconfirmed(held)).find((held) => held);
      const doubt = kept ? null : deletionDoubt(entry.detail, file, { evidence, other });
      if (doubt) {
        return problem(409, { detail: doubt });
      }
      paths.push({ path, shared: kept });
    }
    return paths;
  }

  /** Deletes the torrent's files that no other torrent claims. */
  async function ownedFiles(entry: Entry) {
    if (!entry.storageClaimed && entry.detail.pieces === 0) {
      return null;
    }
    const root = await Effect.runPromise(
      Effect.result(Effect.tryPromise(() => storageRoot(entry.detail.savePath, entry.storageRoot))),
    );
    if (Result.isFailure(root)) {
      return problem(409, {
        detail:
          "The original storage is unavailable. Reconnect it before deleting files, or remove the torrent while keeping its data.",
      });
    }
    await Effect.runPromise(
      Effect.ignore(Effect.tryPromise(async () => await acceptLateShareDates(entry))),
    );
    const shared = storageReservations(new Set([entry]));
    if (shared instanceof ElysiaStatus) {
      return shared;
    }
    return deletableFiles(entry, shared);
  }

  async function deleteOwnedFiles(entry: Entry) {
    await settled(db);
    const paths = await ownedFiles(entry);
    if (!paths || paths instanceof ElysiaStatus) {
      return paths;
    }
    await Promise.all(
      paths.filter((file) => !file.shared).map(({ path }) => rm(path, { force: true })),
    );
    await removeEngineLeftovers(entry.detail);
  }

  /** Removes the entry and its record, retaining its file identities when data is kept. */
  function forget(entry: Entry, deleteFiles: boolean, operationKey?: string) {
    const { id } = entry.detail;
    state.entries.delete(id);
    const abandoned = (entry.hold?.operationIds ?? []).filter(
      (held) =>
        journalEntries(held).size === 0 &&
        ![...state.entries.values()].some((other) => other.hold?.operationIds.includes(held)),
    );
    for (const held of abandoned) {
      releaseJournal(held);
    }
    state.dirtyEntries.delete(entry);
    state.clockedEntries.delete(entry);
    state.persistedEntries.delete(entry);
    state.persistedMetadata.delete(entry);
    state.entryStructures.delete(entry);
    db.transaction((tx) => {
      const retainedKey = `retained:${id}:${new Bun.CryptoHasher("sha256").update(entry.detail.savePath).digest("hex")}`;
      if (!deleteFiles && entry.storageClaimed) {
        const result = JSON.stringify({ files: entry.storageFiles, root: entry.storageRoot });
        tx.insert(operationReceipts)
          .values({
            completedAt: Date.now(),
            createdAt: Date.now(),
            id: retainedKey,
            kind: "retained-storage",
            result,
            status: "done",
            target: id,
          })
          .onConflictDoUpdate({
            set: { completedAt: Date.now(), result },
            target: operationReceipts.id,
          })
          .run();
      } else {
        tx.delete(operationReceipts).where(eq(operationReceipts.id, retainedKey)).run();
      }
      tx.delete(torrentRecords).where(eq(torrentRecords.id, id)).run();
      tx.update(operationReceipts)
        .set({ completedAt: Date.now(), status: "failed" })
        .where(inArray(operationReceipts.id, abandoned))
        .run();
      if (operationKey) {
        tx.update(operationReceipts)
          .set({
            completedAt: Date.now(),
            result: JSON.stringify({ deleteFiles, ok: true }),
            status: "done",
          })
          .where(eq(operationReceipts.id, operationKey))
          .run();
      }
    });
    changed("state");
  }

  async function removalProblem(entry: Entry, deleteFiles: boolean, wanted?: () => boolean) {
    if (deleteFiles && entry.hold) {
      return heldProblem();
    }
    if (wanted && !wanted()) {
      return problem(409, { detail: "This torrent changed before its removal" });
    }
    const owned = deleteFiles ? await ownedFiles(entry) : null;
    return owned instanceof ElysiaStatus ? owned : null;
  }

  async function remove(
    id: string,
    deleteFiles: boolean,
    operationKey?: string,
    wanted?: () => boolean,
  ) {
    if (state.reuseTransition) {
      return problem(409, { detail: "Wait for shared data verification to finish" });
    }
    if (operationKey) {
      const receipt = removalReceipt(id, deleteFiles, operationKey);
      if (receipt) {
        return receipt;
      }
    }
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    if (deleteFiles && entry.imported?.checked === false) {
      return problem(409, {
        detail:
          "Tofu has not checked the files of this imported torrent yet. Verify them before deleting them, or remove the torrent and keep its files.",
      });
    }
    using attempt = new DisposableStack();
    if (operationKey) {
      beginRemoval(entry, deleteFiles, operationKey);
      attempt.defer(() => failPendingRemoval(operationKey));
    }
    entry.verifying?.abort();
    const removed = await serial(
      entry,
      async () => {
        const refused = await removalProblem(entry, deleteFiles, wanted);
        if (refused) {
          return refused;
        }
        await stop(entry);
        if (deleteFiles) {
          const deleted = await deleteOwnedFiles(entry);
          if (deleted instanceof ElysiaStatus) {
            return deleted;
          }
        } else {
          await recordFinished(entry);
        }
        await dropStagedCopies(entry);
        forget(entry, deleteFiles, operationKey);
        if (deleteFiles) {
          await Effect.runPromise(settledOrLogged(db));
        }
        if (
          entry.detail.finalPath !== null &&
          hasOwnFolder(entry.detail) &&
          (deleteFiles || !entry.storageClaimed)
        ) {
          await Effect.runPromise(pruneRenameDirectories([entry.detail.savePath]));
        }
      },
      { allowHeld: true },
    );
    if (removed instanceof ElysiaStatus) {
      return removed;
    }
    return { ok: true };
  }

  function importedTorrents() {
    const imported = [...state.entries.values()].filter((entry) => entry.imported);
    const failed = imported.flatMap(({ detail }) => {
      const reason = detail.verificationError ?? detail.error;
      return reason ? [{ id: detail.id, name: detail.name, reason }] : [];
    });
    const failures = new Set(failed.map(({ id }) => id));
    return {
      failed,
      resumable: imported
        .filter(
          (entry) =>
            entry.imported?.checked &&
            entry.imported.running &&
            entry.paused &&
            !failures.has(entry.detail.id),
        )
        .map(({ detail }) => detail.id),
      waiting: imported.filter(
        (entry) => entry.awaitingVerification === true || entry.verifying !== undefined,
      ).length,
    };
  }

  return {
    addPeer,
    editTags,
    failPendingRemoval,
    importedTorrents,
    pause,
    reannounce,
    remove,
    replaceTrackers,
    resume,
    setFilePriority,
    updateOptions,
  };
}

export type TorrentControls = ReturnType<typeof torrentControls>;
