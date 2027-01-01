import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import type { Engine } from "@zigtorrent/sdk";
import { eq, inArray, sql } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import { createLogger } from "evlog";

import {
  operationReceipts,
  torrentConfig,
  torrentDestinations,
  torrentRecords,
} from "../../../../db/schema";
import type { DatabaseInstance as Database } from "../../../lib/db";
import { settledOrLogged } from "../../../lib/db";
import { logOperation } from "../../../lib/logger.plugin";
import { torrentAdd } from "./add";
import { torrentCompletion } from "./completion";
import { torrentControls } from "./controls";
import type {
  AdoptedTorrent,
  EngineContext,
  EngineOpenOptions,
  EngineState,
  Entry,
  StoredEntry,
} from "./entries";
import { buildDetail, summarizeTorrent } from "./entries";
import { fileReads } from "./file-reads";
import { libraryChanges } from "./library-changes";
import { torrentMoves } from "./moves";
import { resolveTorrentNetwork } from "./network";
import { defaultTorrentNetwork } from "./network-model";
import { networkSession } from "./network-session";
import type { TorrentPersistence } from "./persistence";
import { torrentPersistence } from "./persistence";
import { seedingGoal } from "./policy";
import { torrentQueue } from "./queue";
import { reuseOperations } from "./reuse-operations";
import { seedingRules } from "./seeding-rules";
import { engineSettingsUpdate } from "./settings";
import type { SeedingRule, Settings } from "./settings-model";
import { unsetSeedingRule } from "./settings-model";
import { sourceFiles } from "./source-files";
import { torrentStart } from "./start";
import { storageInspection } from "./storage-inspection";
import { storagePaths } from "./storage-paths";
import { engineTelemetry } from "./telemetry";
import { torrentTransfers } from "./transfers";
import { torrentVerification } from "./verification";

/** Stored settings merged with their defaults, so fields added later exist for older rows. */
function loadSettings(
  db: Database,
  { defaultNetwork, downloadPath }: Pick<EngineOpenOptions, "defaultNetwork" | "downloadPath">,
): Settings {
  const defaults: Settings = {
    alternateSpeed: {
      days: [0, 1, 2, 3, 4, 5, 6],
      downloadLimit: 1024 * 1024,
      enabled: false,
      end: "20:00",
      scheduleEnabled: false,
      start: "08:00",
      uploadLimit: 256 * 1024,
    },
    deleteTorrentFileAfterAdd: false,
    downloadLimit: -1,
    downloadPath,
    incompletePath: null,
    network: { ...structuredClone(defaultTorrentNetwork), ...defaultNetwork },
    notifyOnCompletion: true,
    queue: { enabled: false, maxActive: 5, maxDownloads: 3, maxSeeds: 3 },
    runInBackground: false,
    seeding: { action: "pause", inactiveMinutes: -1, minutes: -1, ratio: -1 },
    seedingConnectionMode: "balanced",
    theme: "system",
    trackerSeeding: [],
    uploadLimit: -1,
  };
  const stored = db.select().from(torrentConfig).where(eq(torrentConfig.key, "settings")).get();
  const saved: Partial<Settings> = stored ? JSON.parse(stored.value) : {};
  const settings: Settings = {
    ...defaults,
    ...saved,
    alternateSpeed: { ...defaults.alternateSpeed, ...saved.alternateSpeed },
    queue: { ...defaults.queue, ...saved.queue },
    seeding: { ...defaults.seeding, ...saved.seeding },
  };
  settings.network = {
    ...defaultTorrentNetwork,
    ...settings.network,
    proxy: { ...defaultTorrentNetwork.proxy, ...settings.network?.proxy },
  };
  return settings;
}

const retriedErrors = ["MissingPieceLayers", "TransferCapacityExceeded", "WouldBlock"];

/** A persisted torrent record, with fields added in later versions filled with their defaults. */
function restoredEntry(
  stored: StoredEntry,
  metadata: string | null,
  queuePosition: number,
  destinationId: () => string,
): Entry {
  const { detail } = stored;
  const storageClaimed = stored.storageClaimed ?? detail.error === null;
  detail.destinationId ??= destinationId();
  detail.storageIssue ??= null;
  if (retriedErrors.some((code) => detail.error?.includes(code))) {
    detail.error = null;
  }
  detail.forceStart ??= false;
  detail.queuePosition ??= queuePosition;
  const seeding: Partial<SeedingRule> = detail.seeding;
  detail.seeding = { ...unsetSeedingRule, ...seeding };
  detail.seedIdleSeconds ??= 0;
  detail.payloadUploaded ??= 0;
  detail.seedLimitReached ??= null;
  detail.autoManaged ??= false;
  detail.categoryId ??= null;
  detail.tags ??= [];
  detail.downloadLimit ??= -1;
  detail.uploadLimit ??= -1;
  detail.strategy ??= "sequential";
  detail.firstLastPriority ??= false;
  detail.superSeeding ??= false;
  detail.finalPath ??= null;
  detail.moveError ??= null;
  return {
    ...stored,
    completion:
      stored.completion ??
      (detail.completedAt === null && (detail.storageIssue === null || detail.seedSeconds === 0)
        ? "pending"
        : "announced"),
    filePaths: stored.filePaths ?? {},
    finalRoot: stored.finalRoot ?? null,
    metadata,
    operation: Promise.resolve(),
    storageClaimed,
    storageFiles: (stored.storageFiles ?? []).filter(
      ({ complete }) => complete || storageClaimed || stored.validateRetained !== undefined,
    ),
    storageRoot: stored.storageRoot ?? null,
    torrent: null,
    validateRetained: stored.validateRetained ?? (storageClaimed && detail.files.length === 0),
  };
}

/** Loads the destination tabs, creating the default one, and the session traffic totals. */
function restoreDestinations(ctx: EngineContext, persistence: TorrentPersistence) {
  const { db, settings, state } = ctx;
  for (const destination of db
    .select()
    .from(torrentDestinations)
    .orderBy(sql`rowid`)
    .all()) {
    state.destinations.set(destination.id, destination);
  }
  if (!state.destinations.has("default")) {
    persistence.storeDestination({
      autoAddTorrentFilesSince: null,
      deleteTorrentFileAfterAdd: null,
      downloadPath: settings.downloadPath,
      icon: "folder",
      id: "default",
      incompletePath: null,
      name: "Downloads",
      pinned: false,
      seeding: null,
    });
  }
  const totals = db.select().from(torrentConfig).where(eq(torrentConfig.key, "traffic")).get();
  if (totals) {
    const parsed: { received: number; uploaded: number } = JSON.parse(totals.value);
    state.received = parsed.received;
    state.uploaded = parsed.uploaded;
  }
  state.sampledReceived = state.received;
  state.sampledUploaded = state.uploaded;
}

const deferredKinds = new Set(["detach", "move"]);
const recoveryRetryMs = 60_000;

/**
 * Opens the torrent engine: it restores settings, destinations and torrents, opens the network,
 * reconciles interrupted operations and inspects storage before any torrent may start.
 */
export async function openTorrentEngine(
  engineOptions: EngineOpenOptions,
  db: Database,
  engine: Engine,
) {
  await mkdir(engineOptions.dataDir, { recursive: true });
  await using startup = new AsyncDisposableStack();

  const now = Date.now();
  const interrupted = new Map<typeof operationReceipts.$inferSelect, Set<Entry>>();
  let lastRecovery = now;
  const state: EngineState = {
    alternateActive: null,
    appliedDownloadLimit: null,
    appliedUploadLimit: null,
    client: null,
    clockedEntries: new Set(),
    closed: false,
    closing: Promise.withResolvers<void>(),
    completionListener: null,
    removalListener: null,
    completionMove: null,
    completionOperation: null,
    destinationOperation: null,
    destinations: new Map(),
    dirtyEntries: new Set(),
    diskCheck: null,
    entries: new Map(),
    entryStructures: new Map(),
    freeSpace: null,
    history: [],
    lastClockPersistAt: 0,
    lastDiskAt: 0,
    lastNetworkAttempt: 0,
    lastPersistAt: 0,
    lastStorageAt: 0,
    lastTelemetryAt: now,
    lastTick: now,
    listeners: new Set(),
    movingDestinations: new Set(),
    networkError: null,
    networkOperation: null,
    networkRequests: new Map(),
    persistedEntries: new Map(),
    persistedMetadata: new Map(),
    queueOperation: null,
    ranges: new Map(),
    readAhead: new Map(),
    ready: false,
    received: 0,
    recovery: null,
    reuseTransition: null,
    sampledReceived: 0,
    sampledUploaded: 0,
    shutdown: new AbortController(),
    startedAt: now,
    stateRevision: 0,
    storageCheck: null,
    telemetryRevision: 0,
    telemetryTimer: null,
    telemetryValues: [],
    timer: setInterval(tick, 1000),
    trafficDirty: false,
    transport: null,
    uploaded: 0,
  };
  startup.defer(() => clearInterval(state.timer));
  const engineSettings = loadSettings(db, engineOptions);
  const ctx: EngineContext = {
    db,
    engine,
    options: engineOptions,
    settings: engineSettings,
    state,
  };

  // Each part receives the context and the parts it builds on; none is a dependency cycle.
  const telemetry = engineTelemetry(ctx);
  const persistence = torrentPersistence(ctx, telemetry);
  const paths = storagePaths(ctx);
  const transfers = torrentTransfers(ctx, persistence);
  const start = torrentStart(ctx, { paths, persistence, telemetry, transfers });
  const storage = storageInspection(ctx, { persistence, start, transfers });
  const queue = torrentQueue(ctx, { persistence, start, storage, telemetry, transfers });
  const storageParts = { paths, persistence, queue, storage, telemetry, transfers };
  const moves = torrentMoves(ctx, storageParts);
  const completion = torrentCompletion(ctx, { moves, persistence });
  const network = networkSession(ctx, { persistence, queue, telemetry, transfers });
  const controls = torrentControls(ctx, { ...storageParts, moves, start });
  const seeding = seedingRules(ctx, { controls, moves });
  const verification = torrentVerification(ctx, storageParts);
  const reads = fileReads(ctx, { persistence, storage, transfers });
  const adding = torrentAdd(ctx, { moves, network, paths, persistence, queue });
  const reuse = reuseOperations(ctx, {
    add: adding,
    paths,
    persistence,
    queue,
    telemetry,
    transfers,
  });
  const { updateSettings } = engineSettingsUpdate(ctx, {
    moves,
    network,
    persistence,
    queue,
    telemetry,
  });

  restoreDestinations(ctx, persistence);
  startup.defer(network.closeNetwork);

  const initialNetwork = resolveTorrentNetwork(engineSettings.network ?? defaultTorrentNetwork);
  if (initialNetwork instanceof ElysiaStatus) {
    state.networkError = initialNetwork.response.detail;
  } else {
    const opened = await network.openNetwork(initialNetwork);
    if (opened instanceof ElysiaStatus) {
      throw new Error(opened.response.detail);
    }
    network.connect(opened);
    queue.applyBandwidth(Date.now());
  }
  for (const row of db
    .select()
    .from(torrentRecords)
    .orderBy(sql`rowid`)
    .all()) {
    const stored: StoredEntry = JSON.parse(row.value);
    state.entries.set(
      stored.detail.id,
      restoredEntry(
        stored,
        row.metadata,
        state.entries.size,
        () => persistence.destinationForPath(dirname(stored.detail.savePath)).id,
      ),
    );
  }
  state.timer.unref();

  /** Reconciles the queue in the background, reporting failures that have no awaiting caller. */
  function manageQueue() {
    if (
      state.queueOperation ||
      state.closed ||
      state.networkOperation ||
      state.networkError ||
      !state.ready
    ) {
      return;
    }
    const managed = async () => {
      const result = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({
            catch: (error) => error,
            try: () => queue.reconcileQueue(),
          }),
        ),
      );
      if (Result.isFailure(result) || result.success instanceof ElysiaStatus) {
        const log = createLogger({
          component: "torrent-queue",
          error: Result.isFailure(result) ? result.failure : result.success,
          operation: "reconcile",
        });
        log.setLevel("error");
        log.emit();
      }
    };
    void managed();
  }

  /** Records the session speed history from the traffic counters since the previous tick. */
  function sampleSpeeds(at: number, seconds: number) {
    const download = Math.max(0, state.received - state.sampledReceived) / Math.max(seconds, 0.001);
    const upload = Math.max(0, state.uploaded - state.sampledUploaded) / Math.max(seconds, 0.001);
    state.sampledReceived = state.received;
    state.sampledUploaded = state.uploaded;
    const previous = state.history.at(-1);
    if (download > 0 || upload > 0 || previous?.download || previous?.upload) {
      state.history.push({ download, time: at, upload });
      if (state.history.length > 120) {
        state.history.shift();
      }
    }
  }

  function tick() {
    const at = Date.now();
    const seconds = (at - state.lastTick) / 1000;
    state.lastTick = at;
    for (const entry of state.entries.values()) {
      if (!entry.paused && entry.torrent && !entry.torrent.waiting) {
        state.clockedEntries.add(entry);
        entry.detail.activeSeconds += seconds;
        // biome-ignore lint/suspicious/noUnnecessaryConditions: Native callbacks change this field after construction.
        if (entry.torrent.done) {
          entry.detail.seedSeconds += seconds;
          entry.detail.seedIdleSeconds += seconds;
        }
      }
      summarizeTorrent(entry);
    }
    queue.applyBandwidth(at);
    network.monitorNetwork(at);
    manageQueue();
    if (at - state.lastPersistAt >= 5000) {
      persistence.checkpoint();
      state.lastPersistAt = at;
    }
    sampleSpeeds(at, seconds);
    // Speeds decay with time even when no transfer event arrives.
    telemetry.publishTelemetry(at);
    if (at - state.lastDiskAt >= 60_000) {
      telemetry.diskSpace();
    }
    storage.sweepStorage(at);
    completion.manageCompletions();
    seeding.manageRemovals(at);
    if (at - lastRecovery >= recoveryRetryMs) {
      recoverInterrupted();
    }
  }

  async function close() {
    if (state.closed) {
      return;
    }
    state.closed = true;
    state.shutdown.abort();
    transfers.interruptVerifications();
    clearInterval(state.timer);
    for (const entry of state.entries.values()) {
      summarizeTorrent(entry);
    }
    state.lastClockPersistAt = 0;
    persistence.checkpoint();
    await Promise.race([
      Promise.all([...state.entries.values()].map(({ recording }) => recording)),
      Bun.sleep(2000),
    ]);
    state.closing.resolve();
    if (state.reuseTransition) {
      state.reuseTransition.controller.abort();
      await state.reuseTransition.done;
    }
    transfers.cancelRanges();
    state.completionMove?.abort();
    await using lifetime = new AsyncDisposableStack();
    lifetime.defer(network.closeNetwork);
    if (state.telemetryTimer) {
      clearTimeout(state.telemetryTimer);
    }
    state.listeners.clear();
    await state.diskCheck;
    await state.storageCheck;
    await state.queueOperation;
    await state.networkOperation;
    await Promise.allSettled([
      state.destinationOperation,
      state.completionOperation,
      state.recovery,
    ]);
    await Promise.allSettled([...state.entries.values()].map((entry) => entry.operation));
    // Drain torrent stores before bounding cleanup of remote router mappings.
    const stopped = await Promise.allSettled(
      [...state.entries.values()].map((entry) => transfers.stop(entry)),
    );
    const failed = stopped.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
      throw failed.reason;
    }
    for (const entry of state.entries.values()) {
      persistence.save(entry);
    }
    persistence.config("traffic", { received: state.received, uploaded: state.uploaded });
  }

  async function recoverRemoval(receipt: typeof operationReceipts.$inferSelect) {
    const { addedAt, deleteFiles } = JSON.parse(receipt.result ?? "{}");
    const entry = state.entries.get(receipt.target);
    const interruptedForThisTorrent = entry !== undefined && entry.detail.addedAt === addedAt;
    if (!interruptedForThisTorrent) {
      controls.failPendingRemoval(receipt.id);
      return;
    }
    const recovered = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: async () => controls.remove(receipt.target, deleteFiles === true, receipt.id),
        }),
      ),
    );
    const failure = Result.isFailure(recovered) ? recovered.failure : recovered.success;
    if (Result.isFailure(recovered) || failure instanceof ElysiaStatus) {
      logOperation("error", {
        component: "torrent-removal",
        dataDir: engineOptions.dataDir,
        error: failure instanceof ElysiaStatus ? failure.response.detail : failure,
        operation: "recover",
      });
    }
    await Effect.runPromise(settledOrLogged(db));
  }

  /** Reconciles one durable operation receipt left pending by an interrupted run. */
  async function recoverReceipt(receipt: typeof operationReceipts.$inferSelect) {
    if (receipt.kind === "reuse") {
      await reuse.finishReuseJournal(receipt.id);
      return;
    }
    if (receipt.kind === "detach") {
      await verification.finishDetachJournal(receipt.id);
      return;
    }
    if (receipt.kind === "move") {
      await moves.finishMoveJournal(receipt.id);
      return;
    }
    if (receipt.kind === "add") {
      db.update(operationReceipts)
        .set({
          completedAt: Date.now(),
          status: state.entries.has(receipt.target) ? "done" : "failed",
        })
        .where(eq(operationReceipts.id, receipt.id))
        .run();
      return;
    }
    if (receipt.kind === "remove") {
      return await recoverRemoval(receipt);
    }
  }

  async function repair(id: string) {
    const entry = persistence.get(id);
    if (entry instanceof ElysiaStatus || !entry.hold) {
      return await verification.repair(id);
    }
    const receipts = db
      .select()
      .from(operationReceipts)
      .where(inArray(operationReceipts.id, entry.hold.operationIds))
      .all();
    const retried = await transfers.serial(
      entry,
      async () => {
        for (const receipt of receipts) {
          // biome-ignore lint/performance/noAwaitInLoops: Each interrupted operation finishes before the next one.
          await recoverReceipt(receipt);
        }
        if (entry.hold) {
          return transfers.heldProblem();
        }
      },
      { allowHeld: true },
    );
    const settled = retried ?? (await queue.reconcileQueue(id));
    return settled instanceof ElysiaStatus ? settled : { ok: true };
  }

  function pendingReceipts() {
    return db.select().from(operationReceipts).where(eq(operationReceipts.status, "pending")).all();
  }

  function deferFileOperations() {
    for (const receipt of pendingReceipts().filter(({ kind }) => deferredKinds.has(kind))) {
      const target = state.entries.get(receipt.target);
      const entries = new Set(
        receipt.kind === "move" ? moves.interruptedEntries(receipt.id) : target && [target],
      );
      interrupted.set(receipt, entries);
      (receipt.kind === "move" ? moves.reserveMoveFiles : verification.reserveDetachedFiles)(
        receipt.id,
      );
      for (const entry of entries) {
        entry.moving = true;
      }
    }
  }

  async function settleInterrupted() {
    for (const [receipt, entries] of [...interrupted]) {
      if (state.closed) {
        return;
      }
      if ([...moves.journalEntries(receipt.id)].some((entry) => entry.locating)) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Each interrupted operation finishes before the next one.
      const settled = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({ catch: (cause) => cause, try: () => recoverReceipt(receipt) }),
        ),
      );
      if (Result.isFailure(settled)) {
        logOperation("error", {
          component: "storage",
          context: { operationId: receipt.id },
          dataDir: engineOptions.dataDir,
          error: settled.failure,
          operation: "recover",
        });
        continue;
      }
      interrupted.delete(receipt);
      for (const entry of entries) {
        entry.moving = [...interrupted.values()].some((others) => others.has(entry));
      }
      telemetry.changed("state");
    }
  }

  function recoverInterrupted() {
    if (interrupted.size === 0 || state.recovery || state.closed || !state.ready) {
      return;
    }
    lastRecovery = Date.now();
    const recover = async () => {
      using completed = new DisposableStack();
      completed.defer(() => {
        state.recovery = null;
      });
      await settleInterrupted();
    };
    state.recovery = recover();
  }

  startup.move();
  await using recovery = new AsyncDisposableStack();
  recovery.defer(close);
  // Reconcile receipts before a restored torrent may resume writing to storage.
  for (const receipt of pendingReceipts().filter(({ kind }) => !deferredKinds.has(kind))) {
    // biome-ignore lint/performance/noAwaitInLoops: Recover each durable operation before starting any torrent.
    await recoverReceipt(receipt);
  }
  deferFileOperations();
  if (state.entries.size === 0) {
    await mkdir(engineSettings.downloadPath, { recursive: true });
  }
  await telemetry.diskSpace();
  await Promise.all(
    [...state.entries.values()]
      .filter((entry) => !entry.moving)
      .map((entry) => storage.inspectStorage(entry)),
  );
  const queued = await queue.reconcileQueue();
  if (queued instanceof ElysiaStatus) {
    throw new Error(queued.response.detail);
  }
  state.telemetryValues = telemetry.measureTelemetry();
  state.ready = true;
  recoverInterrupted();
  verification.resumeUnfinishedChecks();

  function assertReady() {
    if (!state.networkError && (!state.client || state.client.destroyed)) {
      return problem(503, { detail: "The torrent engine has stopped" });
    }
    db.run(sql`SELECT 1 FROM config, torrents, destinations LIMIT 0`);
  }

  function readDetail(id: string) {
    const entry = persistence.get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    return buildDetail(entry);
  }

  recovery.move();
  async function adopt(input: AdoptedTorrent) {
    const adopted = await adding.adopt(input);
    if (!(adopted instanceof ElysiaStatus)) {
      verification.verifyAdopted(adopted.id);
    }
    return adopted;
  }

  return {
    add: adding.add,
    addPeer: controls.addPeer,
    adopt,
    assertReady,
    banPeer: network.banPeer,
    cancelRange: transfers.cancelRange,
    cancelRanges: transfers.cancelRanges,
    cancelReuse: reuse.cancelReuse,
    cancelTorrentFetch: network.cancelTorrentFetch,
    close,
    connectionDiagnostics: telemetry.connectionDiagnostics,
    deleteSource: sourceFiles(ctx).deleteSource,
    detail: readDetail,
    editTags: controls.editTags,
    fetchTorrentFile: network.fetchTorrentFile,
    file: reads.readFile,
    get: persistence.get,
    importedTorrents: controls.importedTorrents,
    locate: verification.locate,
    moveQueue: queue.moveQueue,
    libraryChanges: libraryChanges(),
    pause: controls.pause,
    previewReuse: reuse.previewReuse,
    priority: controls.setFilePriority,
    queueVerification: verification.queueVerification,
    reannounce: controls.reannounce,
    refreshSnapshot: telemetry.refreshSnapshot,
    remove: controls.remove,
    removeDestination: moves.removeDestination,
    rename: moves.rename,
    repair,
    replaceTrackers: controls.replaceTrackers,
    resume: controls.resume,
    reuseProgress: reuse.reuseProgress,
    saveDestination: moves.saveDestination,
    settings: telemetry.publicSettings,
    snapshot: telemetry.snapshot,
    startReuse: reuse.startReuse,
    stateRevision: telemetry.stateRevision,
    startCompletions: (listener: NonNullable<EngineState["completionListener"]>) => {
      state.completionListener = listener;
    },
    seedingGoal: (detail: Entry["detail"]) =>
      seedingGoal(detail, state.destinations, engineSettings),
    previewSeeding: seeding.preview,
    recentRemovals: seeding.recentRemovals,
    startRemovalNotices: (listener: NonNullable<EngineState["removalListener"]>) => {
      state.removalListener = listener;
    },
    subscribeChanges: telemetry.subscribeChanges,
    telemetryRevision: telemetry.telemetryRevision,
    updateDestinationPresentation: moves.updateDestinationPresentation,
    updateOptions: controls.updateOptions,
    updateOrganization: moves.updateOrganization,
    updateSettings,
    verify: verification.verify,
    waitForRange: reads.waitForRange,
  };
}
