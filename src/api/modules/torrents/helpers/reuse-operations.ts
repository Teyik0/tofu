import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";

import { eq } from "drizzle-orm";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { operationReceipts } from "../../../../db/schema";
import { settled } from "../../../lib/db";
import { logOperation } from "../../../lib/logger.plugin";
import type { ReuseJournal, ReuseSource, ReuseTorrentInput } from "../model";
import type { TorrentAdd } from "./add";
import type { EngineContext, Entry } from "./entries";
import { buildDetail } from "./entries";
import { exactLstatSync, identityKey, sameIdentity, sameNumber } from "./file-identity";
import type { ExactStats } from "./file-identity";
import type { Unsettled } from "./interrupted-files";
import { deleteProvenFile, observedFile } from "./interrupted-files";
import type { TorrentPersistence } from "./persistence";
import type { TorrentQueue } from "./queue";
import { pruneRenameDirectories } from "./renames";
import { inspectReuse, inspectReuseFile, verifyReuse } from "./reuse";
import { storageRoot } from "./storage";
import type { StoragePaths } from "./storage-paths";
import {
  missingPath,
  parentDirectories,
  realFolder,
  sharesFiles,
  storagePath,
} from "./storage-paths";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";

type ReusePlan = Effect.Success<ReturnType<typeof inspectReuse>>;
type SelectedSource = ReusePlan["sources"][number] & { sourcePath: string };

/** Maps every target file to a distinct source file of the same size. */
function selectedSources(input: ReuseTorrentInput, plan: ReusePlan) {
  if (
    input.files.length !== plan.files.length ||
    new Set(input.files.map((file) => file.index)).size !== plan.files.length
  ) {
    return problem(400, { detail: "Associate every target file exactly once" });
  }
  const selected: SelectedSource[] = [];
  const identities = new Set<string>();
  const candidatesByPath = new Map(plan.sources.map((file) => [file.path, file]));
  for (const mapping of input.files) {
    const target = plan.files[mapping.index];
    const candidate = candidatesByPath.get(mapping.sourcePath);
    if (
      !(target && candidate) ||
      candidate.size !== target.length ||
      !target.candidates.includes(mapping.sourcePath)
    ) {
      return problem(400, { detail: "Each target must use a source file with the same size" });
    }
    const identity = identityKey(candidate);
    if (identities.has(identity)) {
      return problem(400, { detail: "Choose a distinct source file for every target" });
    }
    identities.add(identity);
    selected.push({ ...candidate, path: target.path, sourcePath: mapping.sourcePath });
  }
  return { identities, selected };
}

function ownsFile({ detail }: Entry, selected: (stored: ExactStats) => boolean) {
  return detail.files.some((file) => {
    const path = storagePath(detail.savePath, file.path);
    if (path instanceof ElysiaStatus) {
      return false;
    }
    const observed = exactLstatSync(path);
    return observed !== undefined && selected(observed);
  });
}

/** Shared data: reusing verified files of another torrent or folder through hard links. */
export function reuseOperations(
  ctx: EngineContext,
  parts: {
    add: TorrentAdd;
    paths: StoragePaths;
    persistence: TorrentPersistence;
    queue: TorrentQueue;
    telemetry: EngineTelemetry;
    transfers: TorrentTransfers;
  },
) {
  const { db, options: engineOptions, state } = ctx;
  const { add } = parts.add;
  const { claimed } = parts.paths;
  const { get, save } = parts.persistence;
  const { reconcileQueue } = parts.queue;
  const { changed } = parts.telemetry;
  const { interruptVerifications, recordingProblem, settleJournal, stop } = parts.transfers;

  function reuseSource(input: ReuseSource) {
    if (Boolean(input.sourceId) === Boolean(input.sourceDirectory)) {
      return problem(400, { detail: "Choose one source torrent or one source folder" });
    }
    if (input.sourceId) {
      const entry = get(input.sourceId);
      if (entry instanceof ElysiaStatus) {
        return entry;
      }
      const detail = buildDetail(entry);
      if (
        detail.storageIssue ||
        detail.files.length === 0 ||
        detail.files.some((file) => file.progress !== 1)
      ) {
        return problem(409, {
          detail: "Complete and verify the source torrent before reusing its files",
        });
      }
      return { directory: realFolder(entry), paths: detail.files.map((file) => file.path) };
    }
    if (!(input.sourceDirectory && isAbsolute(input.sourceDirectory))) {
      return problem(400, { detail: "Choose an absolute source folder on this host" });
    }
    return { directory: resolvePath(input.sourceDirectory), paths: undefined };
  }

  async function previewReuse(input: ReuseSource) {
    const source = reuseSource(input);
    if (source instanceof ElysiaStatus) {
      return source;
    }
    const result = await Effect.runPromise(
      Effect.result(inspectReuse(input.torrent, source.directory, source.paths)),
    );
    if (Result.isFailure(result)) {
      return problem(400, {
        detail:
          "Unable to inspect the torrent and source files. Choose a valid v1 torrent and an accessible folder without symbolic links.",
      });
    }
    const { id, name, files } = result.success;
    if (state.entries.has(id)) {
      return problem(409, { detail: "This torrent is already in your library" });
    }
    return { files, id, name };
  }

  function reuseProgress(operationId: string) {
    const receipt = db
      .select()
      .from(operationReceipts)
      .where(eq(operationReceipts.id, `reuse:${operationId}`))
      .get();
    if (!receipt?.result || receipt.kind !== "reuse") {
      return problem(404, { detail: "Shared data operation not found" });
    }
    return (JSON.parse(receipt.result ?? "null") as ReuseJournal).progress;
  }

  function cancelReuse(operationId: string) {
    if (state.reuseTransition?.id !== operationId) {
      return problem(409, { detail: "This shared data operation is no longer running" });
    }
    const progress = reuseProgress(operationId);
    if (!(progress instanceof ElysiaStatus) && progress.stage === "committing") {
      return problem(409, {
        detail: "The verified torrent is being activated; wait for completion",
      });
    }
    state.reuseTransition.controller.abort();
    return { ok: true };
  }

  /** Removes one provisional link the operation still owns. */
  async function removeProvisionalLink(root: string, file: ReuseJournal["files"][number]) {
    const current = await Effect.runPromise(Effect.result(inspectReuseFile(root, file.path)));
    if (Result.isFailure(current)) {
      if (missingPath(current.failure)) {
        return;
      }
      return problem(409, {
        detail: "A provisional file changed; it was preserved for owner review",
      });
    }
    if (!sameNumber(current.success, file)) {
      return problem(409, {
        detail: "A provisional file was replaced; it was preserved for owner review",
      });
    }
    const path = join(root, file.path);
    const observed = await observedFile(path);
    if (
      observed &&
      (!sameNumber(observed, file) ||
        (await deleteProvenFile({ observed, path }, "linked", claimed)) !== "deleted")
    ) {
      return problem(409, {
        detail: "A provisional file changed; it was preserved for owner review",
      });
    }
  }

  /** Removes the provisional links of an uncommitted operation, preserving any that changed. */
  async function removeProvisionalLinks(journal: ReuseJournal) {
    const root = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: () => storageRoot(journal.root, journal.rootIdentity),
        }),
      ),
    );
    if (Result.isFailure(root)) {
      if (!(missingPath(root.failure) && existsSync(dirname(journal.root)))) {
        return problem(409, {
          detail: "Restore the original shared data folder before recovering the operation",
        });
      }
      return;
    }
    for (const file of journal.files.filter(({ path }) => !claimed(join(journal.root, path)))) {
      // biome-ignore lint/performance/noAwaitInLoops: Reconcile ownership before removing each provisional link.
      const removed = await removeProvisionalLink(journal.root, file);
      if (removed instanceof ElysiaStatus) {
        return removed;
      }
    }
    await Effect.runPromise(
      pruneRenameDirectories(
        parentDirectories(
          journal.root,
          journal.files.map((file) => file.path),
          true,
        ),
      ),
    );
  }

  /** Records every piece and shared file of the entry as verified. */
  function markVerified(
    entry: Entry,
    length: number,
    pieces: number,
    files: ReuseJournal["files"],
  ) {
    entry.detail.downloaded = length;
    entry.detail.progress = 1;
    entry.detail.pieces = pieces;
    entry.detail.verifiedPieces = pieces;
    entry.detail.files = entry.detail.files.map((file) => ({
      ...file,
      downloaded: file.length,
      progress: 1,
    }));
    entry.storageFiles = files.map((file) => ({ ...file, complete: true }));
    save(entry);
  }

  /** Marks a committed torrent's shared files as completely verified. */
  function completeCommittedReuse(entry: Entry, journal: ReuseJournal) {
    if (journal.progress.verified !== journal.progress.total || journal.progress.total <= 0) {
      return problem(409, {
        detail:
          "The verification of this shared data was never recorded as complete. Remove this torrent without deleting its files, then add it again.",
      });
    }
    entry.readOnly = true;
    entry.paused = journal.paused;
    entry.detail.completedAt ??= Date.now();
    markVerified(entry, entry.detail.length, journal.progress.total, journal.files);
  }

  function clearSharedMarks({ files }: ReuseJournal) {
    for (const entry of state.entries.values()) {
      const unshared = Effect.runSync(
        Effect.result(
          Effect.try(
            () =>
              entry.readOnly &&
              ownsFile(entry, (stored) => files.some((file) => sameNumber(file, stored))) &&
              !sharesFiles(entry),
          ),
        ),
      );
      if (Result.isSuccess(unshared) && unshared.success) {
        entry.readOnly = false;
        save(entry);
      }
    }
  }

  /** Reconcile only recorded links and their empty parent directories. */
  async function reconcileReuse(id: string, unfinished: Map<Entry, Unsettled[]>) {
    const receipt = db.select().from(operationReceipts).where(eq(operationReceipts.id, id)).get();
    if (receipt?.status !== "pending") {
      return;
    }
    const journal = JSON.parse(receipt.result ?? "null") as ReuseJournal;
    const entry = state.entries.get(receipt.target);
    const committed = entry?.reuseOperationId === id.slice(6);
    if (committed && entry) {
      const completed = completeCommittedReuse(entry, journal);
      if (completed) {
        unfinished.set(entry, [{ paths: [], reason: completed.response.detail }]);
        return completed;
      }
    } else {
      const removed = await removeProvisionalLinks(journal);
      if (removed instanceof ElysiaStatus) {
        return removed;
      }
      clearSharedMarks(journal);
    }
    if (committed) {
      journal.progress.stage = "done";
    } else if (journal.progress.stage !== "cancelled") {
      journal.progress.stage = "failed";
    }
    db.update(operationReceipts)
      .set({
        completedAt: Date.now(),
        result: JSON.stringify(journal),
        status: committed ? "done" : "failed",
      })
      .where(eq(operationReceipts.id, id))
      .run();
  }

  function finishReuseJournal(id: string) {
    return settleJournal(id, (unfinished) => reconcileReuse(id, unfinished));
  }

  /** The result of an operation ID that already ran, or null for a new operation. */
  function previousReuse(id: string, fingerprint: string) {
    const previous = db.select().from(operationReceipts).where(eq(operationReceipts.id, id)).get();
    if (!previous) {
      return null;
    }
    if (!previous.result) {
      return problem(409, { detail: "The previous operation journal is unavailable" });
    }
    const journal = JSON.parse(previous.result) as ReuseJournal;
    if (journal.fingerprint !== fingerprint) {
      return problem(409, {
        detail: "This operation ID was used for different files or options",
      });
    }
    return previous.status === "done"
      ? { id: previous.target }
      : problem(409, {
          detail:
            "This shared data operation already ran; inspect its status or start a new operation",
        });
  }

  function sourceOwners(identities: Set<string>) {
    const owners: Entry[] = [];
    for (const entry of state.entries.values()) {
      // An unreadable path of another torrent prevents establishing who owns the files.
      const matching = Effect.runSync(
        Effect.result(
          Effect.try(() => ownsFile(entry, (stored) => identities.has(identityKey(stored)))),
        ),
      );
      if (Result.isFailure(matching)) {
        return problem(409, { detail: "Unable to establish ownership of the selected files" });
      }
      if (matching.success) {
        if (entry.detail.files.some((file) => file.progress !== 1) || entry.detail.storageIssue) {
          return problem(409, {
            detail: "A source file belongs to an incomplete or damaged torrent",
          });
        }
        owners.push(entry);
      }
    }
    return owners;
  }

  /** Hard-links each selected source into the provisional root, checking identities on both sides. */
  const linkSources = Effect.fnUntraced(function* (
    root: string,
    directory: string,
    selected: SelectedSource[],
    journal: ReuseJournal,
    signal: AbortSignal,
  ) {
    for (const file of selected) {
      if (signal.aborted) {
        journal.progress.stage = "cancelled";
        break;
      }
      const target = storagePath(root, file.path);
      if (target instanceof ElysiaStatus) {
        return target;
      }
      const current = yield* inspectReuseFile(directory, file.sourcePath);
      if (
        !sameIdentity(current, file) ||
        current.size !== file.size ||
        current.mtimeMs !== file.mtimeMs
      ) {
        return problem(409, {
          detail: "Source files changed after selection; choose them again",
        });
      }
      yield* Effect.tryPromise(() => mkdir(dirname(target), { recursive: true }));
      yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () => link(join(directory, file.sourcePath), target),
      });
      const linked = yield* inspectReuseFile(root, file.path);
      if (!sameIdentity(linked, file)) {
        return problem(409, {
          detail: "Source identity changed while creating shared links",
        });
      }
    }
  });

  /** Hashes the linked data, then checks that no file changed while it was verified. */
  const verifyLinkedData = Effect.fnUntraced(function* (
    id: string,
    plan: ReusePlan,
    selected: SelectedSource[],
    journal: ReuseJournal,
    controller: AbortController,
  ) {
    const cancelled = () => {
      journal.progress.stage = "cancelled";
      db.update(operationReceipts)
        .set({ result: JSON.stringify(journal) })
        .where(eq(operationReceipts.id, id))
        .run();
      return problem(409, {
        detail: "Shared data verification was cancelled; source files were preserved",
      });
    };
    if (!controller.signal.aborted) {
      journal.progress.stage = "verifying";
      db.update(operationReceipts)
        .set({ result: JSON.stringify(journal) })
        .where(eq(operationReceipts.id, id))
        .run();
      let lastPercent = -1;
      const verified = yield* verifyReuse(
        journal.root,
        plan.parsed,
        () => controller.signal.aborted,
        (count, total) => {
          journal.progress.verified = count;
          const percent = Math.floor((count * 100) / total);
          if (percent !== lastPercent) {
            lastPercent = percent;
            db.update(operationReceipts)
              .set({ result: JSON.stringify(journal) })
              .where(eq(operationReceipts.id, id))
              .run();
          }
        },
      ).pipe(Effect.scoped);
      if (!verified) {
        controller.abort();
      }
    }
    if (controller.signal.aborted) {
      return cancelled();
    }
    for (const file of selected) {
      const current = yield* inspectReuseFile(journal.root, file.path);
      if (
        !sameIdentity(current, file) ||
        current.size !== file.size ||
        current.mtimeMs !== file.mtimeMs
      ) {
        return problem(409, {
          detail: "Shared data changed during verification; no torrent was activated",
        });
      }
    }
    if (controller.signal.aborted) {
      return cancelled();
    }
  });

  /** Adds the verified torrent paused over its provisional root, then completes the journal. */
  async function activateReuse(
    id: string,
    input: ReuseTorrentInput,
    plan: ReusePlan,
    selected: SelectedSource[],
    journal: ReuseJournal,
  ) {
    const added = await add(Buffer.from(input.torrent, "base64"), {
      claimExisting: true,
      destinationId: input.destinationId,
      paused: true,
      reuseOperationId: input.operationId,
      reuseRoot: journal.root,
    });
    if (added instanceof ElysiaStatus) {
      return added;
    }
    const entry = state.entries.get(added.id);
    if (!entry) {
      return problem(500, { detail: "The verified torrent could not be activated" });
    }
    entry.paused = input.paused;
    entry.detail.completedAt = Date.now();
    markVerified(entry, plan.parsed.length, plan.parsed.pieces.length, selected);
    journal.progress.stage = "done";
    db.update(operationReceipts)
      .set({ completedAt: Date.now(), result: JSON.stringify(journal), status: "done" })
      .where(eq(operationReceipts.id, id))
      .run();
    return added;
  }

  /** Links, verifies and publishes shared storage as one recoverable journaled operation. */
  const shareStorage = Effect.fnUntraced(function* (
    id: string,
    input: ReuseTorrentInput,
    request: {
      controller: AbortController;
      directory: string;
      fingerprint: string;
      owners: Entry[];
      plan: ReusePlan;
      progress: { journal: ReuseJournal | null };
      selected: SelectedSource[];
    },
    downloadPath: string,
  ) {
    const { controller, directory, owners, plan, progress, selected } = request;
    const root = yield* Effect.tryPromise(() => mkdtemp(join(downloadPath, ".tofu-seed-")));
    const rootIdentity = yield* Effect.tryPromise(() => storageRoot(root, null));
    const journal: ReuseJournal = {
      files: selected,
      fingerprint: request.fingerprint,
      paused: input.paused,
      progress: {
        message: null,
        stage: "preparing",
        total: plan.parsed.pieces.length,
        verified: 0,
      },
      root,
      rootIdentity,
    };
    progress.journal = journal;
    db.insert(operationReceipts)
      .values({
        createdAt: Date.now(),
        id,
        kind: "reuse",
        result: JSON.stringify(journal),
        status: "pending",
        target: plan.id,
      })
      .run();
    for (const entry of owners) {
      entry.readOnly = true;
      save(entry);
    }
    yield* Effect.tryPromise(() => Promise.all(owners.map((entry) => stop(entry))));
    yield* Effect.tryPromise(() => settled(db));
    const linked = yield* linkSources(root, directory, selected, journal, controller.signal);
    if (linked instanceof ElysiaStatus) {
      return linked;
    }
    const verified = yield* verifyLinkedData(id, plan, selected, journal, controller);
    if (verified instanceof ElysiaStatus) {
      return verified;
    }
    journal.progress.stage = "committing";
    db.update(operationReceipts)
      .set({ result: JSON.stringify(journal) })
      .where(eq(operationReceipts.id, id))
      .run();
    return yield* Effect.promise(() => activateReuse(id, input, plan, selected, journal));
  });

  /** Inspects the torrent and its sources once every storage operation has drained. */
  async function reusePlan(input: ReuseTorrentInput) {
    const source = reuseSource(input);
    if (source instanceof ElysiaStatus) {
      return source;
    }
    const destination = state.destinations.get(input.destinationId);
    if (!destination) {
      return problem(404, { detail: "Tab not found" });
    }
    const inspected = await Effect.runPromise(
      Effect.result(inspectReuse(input.torrent, source.directory, source.paths)),
    );
    if (Result.isFailure(inspected)) {
      return problem(400, { detail: "Unable to inspect the selected torrent or source files" });
    }
    const plan = inspected.success;
    if (state.entries.has(plan.id)) {
      return problem(409, { detail: "This torrent is already in your library" });
    }
    const sources = selectedSources(input, plan);
    if (sources instanceof ElysiaStatus) {
      return sources;
    }
    const root = await Effect.runPromise(
      Effect.result(Effect.tryPromise(() => storageRoot(destination.downloadPath, null))),
    );
    if (Result.isFailure(root)) {
      return problem(409, {
        detail: "The destination folder is unavailable. Connect its drive or choose another one.",
      });
    }
    if (sources.selected.some((file) => file.dev !== root.success.dev)) {
      return problem(409, {
        detail:
          "The files are on another drive than the destination. Choose a destination on the same drive.",
      });
    }
    return { destination, directory: source.directory, plan, ...sources };
  }

  /** Reports a link or hashing failure and records its message in the journal. */
  function reuseFailure(id: string, journal: ReuseJournal | null, cause: unknown) {
    logOperation("error", {
      component: "storage",
      dataDir: engineOptions.dataDir,
      error: cause,
      operation: "reuse",
    });
    const message =
      cause instanceof Error && !("code" in cause)
        ? cause.message
        : "Unable to link or read the selected data. Check permissions and use a destination on the same filesystem.";
    if (journal) {
      journal.progress.message = message;
      db.update(operationReceipts)
        .set({ result: JSON.stringify(journal) })
        .where(eq(operationReceipts.id, id))
        .run();
    }
    return problem(409, { detail: message });
  }

  function reuseBlocked() {
    return state.reuseTransition ||
      state.networkOperation ||
      state.destinationOperation ||
      state.recovery ||
      state.closed
      ? problem(409, { detail: "Wait for the current storage or network operation to finish" })
      : null;
  }

  async function recordedSources(input: ReuseTorrentInput) {
    const planned = await reusePlan(input);
    if (planned instanceof ElysiaStatus) {
      return planned;
    }
    const owners = sourceOwners(planned.identities);
    return owners instanceof ElysiaStatus ? owners : await recordingProblem(owners);
  }

  async function startReuse(input: ReuseTorrentInput) {
    const id = `reuse:${input.operationId}`;
    const fingerprint = new Bun.CryptoHasher("sha256").update(JSON.stringify(input)).digest("hex");
    const refused =
      previousReuse(id, fingerprint) ??
      reuseBlocked() ??
      (await recordedSources(input)) ??
      previousReuse(id, fingerprint) ??
      reuseBlocked();
    if (refused) {
      return refused;
    }
    const completed = Promise.withResolvers<void>();
    const transition = {
      controller: new AbortController(),
      done: completed.promise,
      id: input.operationId,
      phase: "draining" as "draining" | "verifying",
    };
    state.reuseTransition = transition;
    const progress: { journal: ReuseJournal | null } = { journal: null };
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      state.reuseTransition = null;
      completed.resolve();
      changed("state");
      if (!state.closed) {
        await reconcileQueue();
      }
    });
    cleanup.defer(async () => {
      if (!progress.journal) {
        return;
      }
      await finishReuseJournal(id);
    });
    interruptVerifications();
    await Promise.allSettled([
      state.queueOperation,
      state.storageCheck,
      ...[...state.entries.values()].map((entry) => entry.operation),
    ]);
    transition.phase = "verifying";
    const planned = await reusePlan(input);
    if (planned instanceof ElysiaStatus) {
      return planned;
    }
    // Include physical aliases outside the selected torrent, while unrelated transfers keep running.
    const owners = sourceOwners(planned.identities);
    if (owners instanceof ElysiaStatus) {
      return owners;
    }
    // Link and hashing failures are reported in the journal and returned as a conflict.
    const result = await Effect.runPromise(
      Effect.result(
        shareStorage(
          id,
          input,
          {
            controller: transition.controller,
            directory: planned.directory,
            fingerprint,
            owners,
            plan: planned.plan,
            progress,
            selected: planned.selected,
          },
          planned.destination.downloadPath,
        ),
      ),
    );
    const { journal } = progress;
    if (Result.isFailure(result)) {
      return reuseFailure(id, journal, result.failure);
    }
    if (result.success instanceof ElysiaStatus && journal) {
      journal.progress.message = result.success.response.detail;
      db.update(operationReceipts)
        .set({ result: JSON.stringify(journal) })
        .where(eq(operationReceipts.id, id))
        .run();
    }
    return result.success;
  }

  return { cancelReuse, finishReuseJournal, previewReuse, reuseProgress, startReuse };
}
