import { statSync } from "node:fs";
import { basename } from "node:path";

import { DrizzleQueryError } from "drizzle-orm";
import { Effect, Result } from "effect";
import { problem } from "elysia";
import { createLogger } from "evlog";

import { torrentConfig, torrentDestinations, torrentRecords } from "../../../../db/schema";
import type { DatabaseConnection } from "../../../lib/db";
import type { Destination } from "../../destinations/model";
import type { EngineContext, Entry, StoredEntry } from "./entries";
import { databaseFullMessage } from "./entries";
import type { Settings } from "./settings-model";
import { foldedPath } from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";

/** Durable torrent records, destinations and settings, with the periodic checkpoint. */
export function torrentPersistence(ctx: EngineContext, telemetry: EngineTelemetry) {
  const { db, options: engineOptions, state } = ctx;
  const { changed } = telemetry;

  function get(id: string) {
    const entry = state.entries.get(id);
    if (!entry) {
      return problem(404, { detail: "Torrent not found" });
    }
    return entry;
  }

  function config(
    key: string,
    value: Settings | { received: number; uploaded: number },
    connection?: DatabaseConnection,
  ) {
    const database = connection ?? db;
    const serialized = JSON.stringify(value);
    database
      .insert(torrentConfig)
      .values({ key, value: serialized })
      .onConflictDoUpdate({ set: { value: serialized }, target: torrentConfig.key })
      .run();
    if (!connection && key === "settings") {
      changed("state");
    }
  }

  /** The fields whose change is published as a state revision, beyond counters and clocks. */
  function entryStructure(entry: Entry) {
    const { detail } = entry;
    return JSON.stringify({
      autoManaged: detail.autoManaged,
      categoryId: detail.categoryId,
      completedAt: detail.completedAt,
      destinationId: detail.destinationId,
      downloadLimit: detail.downloadLimit,
      error: detail.error,
      files: detail.files.map((file) => [file.path, file.priority]),
      finalPath: detail.finalPath,
      firstLastPriority: detail.firstLastPriority,
      forceStart: detail.forceStart,
      id: detail.id,
      magnet: detail.magnet,
      moveError: detail.moveError,
      moving: entry.moving ?? false,
      name: detail.name,
      paused: entry.paused,
      queuePosition: detail.queuePosition,
      savePath: detail.savePath,
      seeding: detail.seeding,
      seedLimitReached: detail.seedLimitReached,
      sharedData: entry.readOnly === true,
      storageIssue: detail.storageIssue,
      strategy: detail.strategy,
      superSeeding: detail.superSeeding,
      tags: detail.tags,
      trackers: detail.trackers.map((tracker) => tracker.url),
      uploadLimit: detail.uploadLimit,
      verifying: entry.verifying !== undefined,
    });
  }

  function save(entry: Entry, connection?: DatabaseConnection) {
    const settled = state.persistedEntries.get(entry);
    if (entry.locating && settled !== undefined) {
      return settled;
    }
    const database = connection ?? db;
    const { detail, metadata } = entry;
    const value = JSON.stringify({
      checkOrder: entry.checkOrder,
      completion: entry.completion,
      detail,
      filePaths: entry.filePaths,
      finalRoot: entry.finalRoot,
      hold: entry.hold,
      imported: entry.imported,
      openedFiles: entry.openedFiles,
      provenBytes: entry.provenBytes,
      paused: entry.paused,
      placed: entry.placed,
      readOnly: entry.readOnly,
      reuseOperationId: entry.reuseOperationId,
      source: entry.source,
      storageClaimed: entry.storageClaimed,
      storageFiles: entry.storageFiles,
      storageRoot: entry.storageRoot,
      validateRetained: entry.validateRetained,
    } satisfies StoredEntry);
    const metadataSaved =
      state.persistedMetadata.has(entry) && state.persistedMetadata.get(entry) === metadata;
    if (metadataSaved && state.persistedEntries.get(entry) === value) {
      return value;
    }
    if (!connection) {
      state.dirtyEntries.add(entry);
    }
    database
      .insert(torrentRecords)
      .values({ id: detail.id, metadata, value })
      .onConflictDoUpdate({
        set: metadataSaved ? { value } : { metadata, value },
        target: torrentRecords.id,
      })
      .run();
    if (!connection) {
      state.persistedEntries.set(entry, value);
      state.persistedMetadata.set(entry, metadata);
      state.dirtyEntries.delete(entry);
      state.clockedEntries.delete(entry);
      const structure = entryStructure(entry);
      if (state.entryStructures.get(entry) !== structure) {
        state.entryStructures.set(entry, structure);
        changed("state");
      }
    }
    return value;
  }

  function writeDestination(destination: Destination, connection?: DatabaseConnection) {
    const database = connection ?? db;
    const { id, ...presentation } = destination;
    database
      .insert(torrentDestinations)
      .values(destination)
      .onConflictDoUpdate({ set: presentation, target: torrentDestinations.id })
      .run();
  }

  function storeDestination(destination: Destination, connection?: DatabaseConnection) {
    writeDestination(destination, connection);
    state.destinations.set(destination.id, destination);
    if (!connection) {
      changed("state");
    }
    return destination;
  }

  function plannedDestination(downloadPath: string): Destination {
    const key = foldedPath(downloadPath);
    return (
      [...state.destinations.values()].find(
        (destination) => foldedPath(destination.downloadPath) === key,
      ) ?? {
        autoAddTorrentFilesSince: null,
        deleteTorrentFileAfterAdd: null,
        downloadPath,
        icon: "folder",
        id: crypto.randomUUID(),
        incompletePath: null,
        name: basename(downloadPath) || "Downloads",
        pinned: false,
        seeding: null,
      }
    );
  }

  function destinationForPath(downloadPath: string) {
    const destination = plannedDestination(downloadPath);
    return state.destinations.get(destination.id) ?? storeDestination(destination);
  }

  function pauseDownloadsOnDatabaseVolume() {
    // Downloads elsewhere keep running when the database volume cannot be identified.
    const volume = Effect.runSync(
      Effect.result(Effect.try(() => statSync(db.$client.filename).dev)),
    );
    if (Result.isFailure(volume)) {
      return;
    }
    for (const entry of state.entries.values()) {
      if (
        entry.paused ||
        !entry.torrent ||
        entry.torrent.done ||
        entry.storageRoot?.dev !== volume.success
      ) {
        continue;
      }
      // Each native pause is independent; one failure must not keep the others writing.
      const paused = Effect.runSync(Effect.result(Effect.try(() => entry.torrent?.pause())));
      if (Result.isFailure(paused)) {
        const pauseLog = createLogger({
          component: "torrent-persistence",
          context: { torrentId: entry.detail.id },
          error: paused.failure,
          operation: "pause",
        });
        pauseLog.setLevel("error");
        pauseLog.emit();
        continue;
      }
      entry.paused = true;
      entry.detail.error = databaseFullMessage;
      state.dirtyEntries.add(entry);
    }
    changed("state");
  }

  function checkpoint() {
    const saved = new Map<Entry, string>();
    const now = Date.now();
    // Activity clocks advance every second; persist them each minute and on shutdown only.
    const clocked = now - state.lastClockPersistAt >= 60_000;
    const entries = clocked
      ? new Set([...state.dirtyEntries, ...state.clockedEntries])
      : state.dirtyEntries;
    // The checkpoint transaction is the database boundary for queued and counter changes.
    const persisted = Effect.runSync(
      Effect.result(
        Effect.try({
          catch: (error) => error,
          try: () =>
            db.transaction((tx) => {
              for (const entry of entries) {
                saved.set(entry, save(entry, tx));
              }
              if (state.trafficDirty) {
                config("traffic", { received: state.received, uploaded: state.uploaded }, tx);
              }
            }),
        }),
      ),
    );
    if (Result.isFailure(persisted)) {
      const error = persisted.failure;
      const log = createLogger({
        component: "torrent-persistence",
        dataDir: engineOptions.dataDir,
        error,
        operation: "checkpoint",
      });
      log.setLevel("error");
      log.emit();
      const cause = error instanceof DrizzleQueryError ? error.cause : error;
      if (cause instanceof Error && "code" in cause && cause.code === "SQLITE_FULL") {
        pauseDownloadsOnDatabaseVolume();
      }
      // Keep dirty entries and traffic counters until a transaction commits.
      return;
    }
    for (const [entry, value] of saved) {
      state.persistedEntries.set(entry, value);
      state.persistedMetadata.set(entry, entry.metadata);
      state.clockedEntries.delete(entry);
    }
    if (clocked) {
      state.lastClockPersistAt = now;
    }
    state.dirtyEntries.clear();
    state.trafficDirty = false;
  }

  return {
    checkpoint,
    config,
    destinationForPath,
    get,
    plannedDestination,
    save,
    storeDestination,
    writeDestination,
  };
}

export type TorrentPersistence = ReturnType<typeof torrentPersistence>;
