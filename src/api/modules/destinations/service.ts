import { Context, Effect, Layer } from "effect";
import { ElysiaStatus } from "elysia";
import type * as v from "valibot";

import { Database } from "../../lib/db";
import { AniList } from "../anilist/service";
import { Automation } from "../automation/service";
import { TorrentClient } from "../torrents/service";
import { TorrentFolders } from "../torrents/services/folders";
import type { DestinationInput, destinationWithinRootSchema } from "./model";
import { StorageRoots } from "./services/storage-roots";

export class Destinations extends Context.Service<Destinations, Effect.Success<typeof make>>()(
  "tofu/destinations",
) {}

/** Thread changes and their effects on watched folders, automation rules and AniList templates. */
const make = Effect.gen(function* () {
  const db = yield* Database;
  const torrents = yield* TorrentClient;
  const torrentFolders = yield* TorrentFolders;
  const storageRoots = yield* StorageRoots;
  const automation = yield* Automation;
  const anilist = yield* AniList;

  const save = Effect.fn("Destinations.save")(function* (
    id: string | null,
    input: DestinationInput,
  ) {
    const destination = yield* Effect.promise(() => torrents.saveDestination(id, input));
    if (destination instanceof ElysiaStatus) {
      return destination;
    }
    // Watched folders follow the thread's folder.
    yield* torrentFolders.sync;
    return destination;
  });

  const saveWithinRoot = Effect.fn("Destinations.saveWithinRoot")(function* (
    input: v.InferOutput<typeof destinationWithinRootSchema>,
  ) {
    const downloadPath = yield* storageRoots.resolveFolder(input.rootId, input.folder);
    if (downloadPath instanceof ElysiaStatus) {
      return downloadPath;
    }
    return yield* save(input.id ?? null, {
      downloadPath,
      moveFiles: input.moveFiles,
      name: input.name,
    });
  });

  const remove = Effect.fn("Destinations.remove")(function* (id: string) {
    const result = yield* Effect.promise(() => torrents.removeDestination(id));
    if (result instanceof ElysiaStatus) {
      return result;
    }
    yield* torrentFolders.sync;
    db.transaction((tx) => {
      automation.reassignDestination(result.removed, tx);
      anilist.reassignDestination(result.removed, tx);
    });
    automation.refreshState();
    anilist.refreshState();
    return result;
  });

  return { remove, save, saveWithinRoot };
});

export const destinationsLayer = Layer.effect(Destinations, make);
