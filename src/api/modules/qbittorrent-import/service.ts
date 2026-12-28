import { stat } from "node:fs/promises";

import { Context, Effect, Layer, Result } from "effect";
import { problem } from "elysia";

import { TorrentClient } from "../torrents/service";
import type { ImportPlan } from "./helpers/plan";
import { planImport } from "./helpers/plan";
import { resumedTorrent } from "./helpers/resume";
import { readStorage } from "./helpers/storages";
import type { ImportPreview, QbittorrentImportInput } from "./model";

export class QbittorrentImport extends Context.Service<
  QbittorrentImport,
  Effect.Success<typeof make>
>()("tofu/qbittorrent-import") {}

const torrentsReadAtOnce = 16;
function claimOnce(plans: ImportPlan[]) {
  const claimed = new Map<string, string>();
  return plans.map((plan) => {
    const { preview } = plan;
    if (preview.verdict === "refused") {
      return preview;
    }
    const paths = plan.files.map(({ local }) => `${preview.savePath}/${local}`);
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

const make = Effect.gen(function* () {
  const torrents = yield* TorrentClient;

  const preview = Effect.fn("QbittorrentImport.preview")(function* ({
    folder,
    replacements,
  }: QbittorrentImportInput) {
    const read = yield* Effect.result(readStorage(folder));
    if (Result.isFailure(read)) {
      return problem(409, { detail: "The qBittorrent data cannot be read" });
    }
    if (!read.success) {
      return problem(404, {
        detail:
          "No qBittorrent torrents were found. Choose the folder that contains BT_backup or torrents.db.",
      });
    }
    const { sources, storage } = read.success;
    const known = new Set(torrents.snapshot(null, false).torrents.map(({ id }) => id));
    const plans = yield* Effect.forEach(
      sources,
      (source) =>
        Effect.gen(function* () {
          if (Result.isFailure(source)) {
            return null;
          }
          const resumed = yield* Effect.result(Effect.try(() => resumedTorrent(source.success)));
          return Result.isFailure(resumed)
            ? null
            : yield* planImport(resumed.success, { known, replacements });
        }),
      { concurrency: torrentsReadAtOnce },
    );
    const readable = plans.filter((plan) => plan !== null);
    const previews = claimOnce(readable);
    const folders = [...new Set(previews.map(({ savePath }) => savePath))];
    const missing = yield* Effect.forEach(
      folders,
      (path) =>
        Effect.tryPromise(() => stat(path)).pipe(
          Effect.as<string[]>([]),
          Effect.orElseSucceed(() => [path]),
        ),
      { concurrency: torrentsReadAtOnce },
    );
    return {
      folder: read.success.folder,
      missingFolders: missing.flat(),
      storage,
      torrents: previews,
      unreadable: plans.length - readable.length,
    } satisfies ImportPreview;
  });

  return { preview };
});

export const qbittorrentImportLayer = Layer.effect(QbittorrentImport, make);
