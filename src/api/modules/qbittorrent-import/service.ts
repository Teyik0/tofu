import { EventEmitter } from "node:events";

import { Context, Deferred, Effect, Layer, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { logOperation } from "../../lib/logger.plugin";
import type { AdoptedTorrent } from "../torrents/helpers/entries";
import { foldedPath } from "../torrents/helpers/storage-paths";
import { TorrentClient } from "../torrents/service";
import { adoptedTorrent } from "./helpers/adoption";
import type { CategorizedFolder } from "./helpers/categories";
import { importedCategories } from "./helpers/categories";
import { missingFolders } from "./helpers/missing";
import type { ImportPlan } from "./helpers/plan";
import { knownTorrent, planImport } from "./helpers/plan";
import { resumedTorrent } from "./helpers/resume";
import { qbittorrentRuns } from "./helpers/running";
import type { StoredTorrent } from "./helpers/storages";
import { openStorage, removePrivateCopies } from "./helpers/storages";
import type {
  ImportPreview,
  ImportPreviewCategory,
  ImportReport,
  ImportStatus,
  QbittorrentImportInput,
  StartQbittorrentImport,
} from "./model";

export class QbittorrentImport extends Context.Service<
  QbittorrentImport,
  Effect.Success<typeof make>
>()("tofu/qbittorrent-import") {}

type Refusal = ElysiaStatus<404, { detail: string }> | ElysiaStatus<409, { detail: string }>;

const announceInterval = 1000;
const torrentsReadAtOnce = 16;
const changedMessage = "This torrent cannot be read any more. Look at the list again.";
const unexpectedMessage = "An unexpected error stopped the import of this torrent.";

function claimOnce(plans: Pick<ImportPlan, "files" | "preview">[]) {
  const claimed = new Map<string, string>();
  return plans.map(({ files, preview }) => {
    if (preview.verdict === "refused") {
      return preview;
    }
    const paths = files.map(({ local }) => foldedPath(`${preview.savePath}/${local}`));
    const owner = paths.map((path) => claimed.get(path)).find((name) => name !== undefined);
    if (owner !== undefined) {
      return {
        ...preview,
        reason: `Its files already belong to another torrent of this import: ${owner}`,
        verdict: "refused" as const,
      };
    }
    for (const path of paths) {
      claimed.set(path, preview.name);
    }
    return preview;
  });
}

const opened = Effect.fn("QbittorrentImport.opened")(function* (folder: string | undefined) {
  const storage = yield* Effect.result(openStorage(folder));
  if (Result.isFailure(storage)) {
    return problem(409, { detail: "The qBittorrent data cannot be read" });
  }
  return (
    storage.success ??
    problem(404, {
      detail:
        "No qBittorrent torrents were found. Choose the folder that contains BT_backup or torrents.db.",
    })
  );
});

const resumed = Effect.fn("QbittorrentImport.resumed")(function* ({ read }: StoredTorrent) {
  const source = yield* read;
  return yield* Effect.try(() => resumedTorrent(source));
});

const make = Effect.gen(function* () {
  const engine = yield* TorrentClient;
  const scope = yield* Effect.scope;
  const events = new EventEmitter<{ changed: [] }>();
  const state: { announced: string; report: ImportReport | null } = { announced: "", report: null };
  yield* removePrivateCopies;

  function known(id: string) {
    return !(engine.get(id) instanceof ElysiaStatus);
  }

  const planned = Effect.fn("QbittorrentImport.planned")(function* (
    stored: StoredTorrent,
    replacements: QbittorrentImportInput["replacements"],
  ) {
    return yield* planImport(yield* resumed(stored), { known, replacements });
  });

  const plannedOnce = Effect.fn("QbittorrentImport.plannedOnce")(function* (
    torrents: StoredTorrent[],
    replacements: QbittorrentImportInput["replacements"],
  ) {
    const plans = yield* Effect.forEach(
      torrents,
      (stored) =>
        planned(stored, replacements).pipe(
          Effect.map(({ files, preview: item }) => ({ files, preview: item })),
          Effect.orElseSucceed(() => null),
        ),
      { concurrency: torrentsReadAtOnce },
    );
    return claimOnce(plans.filter((plan) => plan !== null));
  });

  const preview = Effect.fn("QbittorrentImport.preview")(function* ({
    folder,
    replacements,
  }: QbittorrentImportInput) {
    const storage = yield* opened(folder);
    if (storage instanceof ElysiaStatus) {
      return storage;
    }
    const torrents = yield* plannedOnce(storage.torrents, replacements);
    const categories = importedCategories(
      torrents.filter(({ verdict }) => verdict !== "refused"),
      engine.snapshot(null, false).destinations,
    );
    return {
      categories: [...new Set(categories.values())],
      folder: storage.folder,
      missingFolders: yield* missingFolders(torrents),
      running: yield* qbittorrentRuns(),
      storage: storage.storage,
      torrents,
      unreadable: storage.torrents.length - torrents.length,
    } satisfies ImportPreview;
  }, Effect.scoped);

  const categoryIds = Effect.fn("QbittorrentImport.categoryIds")(function* (
    folders: CategorizedFolder[],
  ) {
    const ids = new Map<ImportPreviewCategory, string | null>();
    return yield* Effect.forEach(
      importedCategories(folders, engine.snapshot(null, false).destinations),
      ([name, category]) =>
        Effect.gen(function* () {
          if (!ids.has(category)) {
            const saved = category.destinationId
              ? { id: category.destinationId }
              : yield* Effect.tryPromise(() =>
                  engine.saveDestination(null, {
                    downloadPath: category.folder,
                    name: category.name,
                  }),
                );
            ids.set(category, saved instanceof ElysiaStatus ? null : saved.id);
          }
          return [name, ids.get(category) ?? null] as const;
        }),
    ).pipe(Effect.map((entries) => new Map(entries)));
  });

  const adopt = Effect.fn("QbittorrentImport.adopt")(function* (input: AdoptedTorrent) {
    const adopted = yield* Effect.result(
      Effect.tryPromise({ catch: (cause) => cause, try: () => engine.adopt(input) }),
    );
    if (Result.isSuccess(adopted)) {
      return adopted.success instanceof ElysiaStatus ? adopted.success.response.detail : null;
    }
    logOperation("error", {
      component: "qbittorrent-import",
      error: adopted.failure,
      operation: "adopt",
    });
    return unexpectedMessage;
  });

  const importTorrent = Effect.fn("QbittorrentImport.importTorrent")(function* (
    stored: StoredTorrent,
    replacements: QbittorrentImportInput["replacements"],
    categories: ReadonlyMap<string, string | null>,
  ) {
    const sourceId = stored.id;
    const plan = yield* Effect.result(planned(stored, replacements));
    if (Result.isFailure(plan)) {
      return { magnet: null, name: sourceId, paths: [], reason: changedMessage, sourceId };
    }
    const { category, magnet, name, paths, reason } = plan.success.preview;
    const adoption = adoptedTorrent(plan.success, categories.get(category ?? "") ?? null);
    if (adoption === null) {
      return { magnet, name, paths, reason, sourceId };
    }
    const refused = yield* adopt(adoption);
    return refused === null ? null : { magnet, name, paths: [], reason: refused, sourceId };
  });

  const importTorrents = Effect.fn("QbittorrentImport.importTorrents")(function* (
    { selected, torrents }: { selected: StoredTorrent[]; torrents: StoredTorrent[] },
    replacements: QbittorrentImportInput["replacements"],
    report: ImportReport,
  ) {
    const previews = yield* plannedOnce(torrents, replacements);
    const chosen = new Set(selected.map(({ id }) => id));
    const others = previews.filter(({ sourceId }) => !chosen.has(sourceId));
    const refused = others.filter(({ verdict }) => verdict === "refused");
    const unknown = refused.filter(({ reason }) => reason !== knownTorrent);
    report.known = refused.length - unknown.length;
    report.leftOut = others.length - refused.length;
    report.notImported.push(
      ...unknown.map(({ magnet, name, paths, reason, sourceId }) => ({
        magnet,
        name,
        paths,
        reason,
        sourceId,
      })),
    );
    report.unreadable = torrents.length - previews.length;
    const categories = yield* categoryIds(
      previews.filter(({ sourceId, verdict }) => chosen.has(sourceId) && verdict !== "refused"),
    );
    for (const stored of selected) {
      if (report.stopped) {
        return;
      }
      const refusal = yield* importTorrent(stored, replacements, categories);
      if (refusal === null) {
        report.imported += 1;
      } else {
        report.notImported.push(refusal);
      }
      report.done += 1;
    }
  });

  const start = Effect.fn("QbittorrentImport.start")(function* (input: StartQbittorrentImport) {
    if (state.report?.finished === false) {
      return problem(409, { detail: "An import is already running" });
    }
    const report: ImportReport = {
      done: 0,
      finished: false,
      found: 0,
      imported: 0,
      known: 0,
      leftOut: 0,
      notImported: [],
      stopped: false,
      total: input.torrents.length,
      unreadable: 0,
    };
    const previous = state.report;
    state.report = report;
    const accepted = yield* Deferred.make<Refusal | null>();
    const refuse = Effect.fnUntraced(function* (refusal: Refusal) {
      state.report = previous;
      yield* Deferred.succeed(accepted, refusal);
    });
    const run = Effect.gen(function* () {
      const running = yield* qbittorrentRuns();
      if (running === true) {
        return yield* refuse(
          problem(409, { detail: "Close qBittorrent first, then start the import." }),
        );
      }
      if (running === null && !input.closed) {
        return yield* refuse(problem(409, { detail: "Confirm that qBittorrent is closed." }));
      }
      const storage = yield* opened(input.folder);
      if (storage instanceof ElysiaStatus) {
        return yield* refuse(storage);
      }
      const wanted = new Set(input.torrents);
      const selected = storage.torrents.filter(({ id }) => wanted.has(id));
      report.found = storage.torrents.length;
      report.total = selected.length;
      yield* Deferred.succeed(accepted, null);
      yield* importTorrents({ selected, torrents: storage.torrents }, input.replacements, report);
    }).pipe(
      Effect.scoped,
      Effect.tapCause((error) =>
        Effect.sync(() =>
          logOperation("error", { component: "qbittorrent-import", error, operation: "import" }),
        ),
      ),
      Effect.ensuring(
        Effect.gen(function* () {
          report.finished = true;
          yield* Deferred.succeed(accepted, null);
        }),
      ),
    );
    yield* Effect.forkIn(run, scope);
    return (yield* Deferred.await(accepted)) ?? { ok: true };
  });

  function status(): ImportStatus {
    const { failed, resumable, waiting } = engine.importedTorrents();
    return { failed, report: state.report, resumable: resumable.length, waiting };
  }

  const resume = Effect.fn("QbittorrentImport.resume")(function* () {
    const outcomes = yield* Effect.forEach(
      engine.importedTorrents().resumable,
      (id) => Effect.tryPromise(() => engine.resume(id)),
      { concurrency: "unbounded" },
    );
    const refused = outcomes.filter((outcome) => outcome instanceof ElysiaStatus).length;
    return { refused, resumed: outcomes.length - refused };
  });

  function stop() {
    if (state.report?.finished === false) {
      state.report.stopped = true;
    }
    return { ok: true };
  }

  yield* Effect.acquireRelease(
    Effect.sync(() =>
      setInterval(() => {
        const current = JSON.stringify(status());
        if (current !== state.announced) {
          state.announced = current;
          events.emit("changed");
        }
      }, announceInterval).unref(),
    ),
    (timer) => Effect.sync(() => clearInterval(timer)),
  );

  return { events, preview, resume, start, status, stop };
});

export const qbittorrentImportLayer = Layer.effect(QbittorrentImport, make);
