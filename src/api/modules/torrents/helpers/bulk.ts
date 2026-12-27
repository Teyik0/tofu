import { Effect } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { logOperation } from "../../../lib/logger.plugin";
import type { BulkAction, BulkResult } from "../model";
import type { TorrentClient } from "../service";

interface Refusal {
  response: { detail?: string };
  status: number;
}
type Outcome = { ok: boolean } | Refusal;

interface BulkContext {
  categoryRefusal: Refusal | undefined;
  engine: TorrentClient["Service"];
  refusal: () => Refusal | undefined;
  removalKey: (id: string) => string | undefined;
}

function operation(input: BulkAction, { categoryRefusal, engine, removalKey }: BulkContext) {
  switch (input.action) {
    case "pause":
      return engine.pause;
    case "resume":
      return engine.resume;
    case "verify":
      return engine.queueVerification;
    case "announce":
      return engine.reannounce;
    case "tags":
      return (id: string) => engine.editTags(id, input);
    case "remove": {
      const added = new Map(input.torrents.map(({ addedAt, id }) => [id, addedAt]));
      return (id: string) => {
        const entry = engine.get(id);
        if (!(entry instanceof ElysiaStatus) && entry.detail.addedAt !== added.get(id)) {
          return problem(409, {
            detail: "This torrent was removed and added again. Select it again to remove it.",
          });
        }
        return engine.remove(id, input.deleteFiles, removalKey(id));
      };
    }
    case "category":
      return (id: string) => {
        const entry = engine.get(id);
        if (entry instanceof ElysiaStatus) {
          return entry;
        }
        if (entry.detail.autoManaged && categoryRefusal) {
          return categoryRefusal;
        }
        return engine.updateOrganization(id, { categoryId: input.categoryId });
      };
    default:
      return input satisfies never;
  }
}

function sharesFiles(input: BulkAction) {
  return input.action === "category" || (input.action === "remove" && input.deleteFiles);
}

export async function runBulkAction(
  input: BulkAction,
  ids: Iterable<string>,
  context: BulkContext,
): Promise<BulkResult[]> {
  const run: (id: string) => Outcome | Promise<Outcome> = operation(input, context);
  const settle = (id: string) =>
    Effect.tryPromise({
      catch: (cause) => cause,
      try: async () => context.refusal() ?? (await run(id)),
    }).pipe(
      Effect.match({
        onFailure: (error): BulkResult => {
          logOperation("error", {
            component: "torrent-bulk",
            context: { torrentId: id },
            error,
            operation: input.action,
          });
          return { detail: "An unexpected error occurred", id, outcome: "failed", status: 500 };
        },
        onSuccess: (result): BulkResult =>
          "response" in result
            ? {
                detail: result.response.detail ?? "The action was refused",
                id,
                outcome: "failed",
                status: result.status,
              }
            : { id, outcome: input.action === "verify" ? "started" : "done" },
      }),
    );
  return await Effect.runPromise(
    Effect.forEach(new Set(ids), settle, { concurrency: sharesFiles(input) ? 1 : "unbounded" }),
  );
}
