import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";

import { Context, Effect, Layer, Result, Semaphore } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { version } from "../../../../../package.json";
import { trackerUrls } from "../helpers/entries";
import type { TorrentCreationInput } from "../model";
import type { TorrentClient } from "../service";
import { ZigTorrent } from "./zigtorrent";

export class TorrentCreation extends Context.Service<
  TorrentCreation,
  Effect.Success<typeof make>
>()("tofu/torrent-creation") {}

/** The paused import is owned locally until every original piece has been verified. */
export const seedGeneratedTorrent = Effect.fn("TorrentCreation.seedGenerated")(function* (
  engine: TorrentClient["Service"],
  bytes: Uint8Array,
  directory: string,
) {
  const state: { cleanup: Awaited<ReturnType<typeof engine.remove>> | null } = {
    cleanup: null,
  };
  const result = yield* Effect.acquireUseRelease(
    Effect.tryPromise(() =>
      engine.add(bytes, { claimExisting: true, downloadPath: directory, paused: true }),
    ).pipe(Effect.map((added) => ({ added, committed: false }))),
    (reservation) =>
      Effect.gen(function* () {
        const { added } = reservation;
        if (added instanceof ElysiaStatus) {
          return added;
        }
        const located = yield* Effect.tryPromise(async () => engine.locate(added.id, directory));
        if (located instanceof ElysiaStatus) {
          return located;
        }
        const detail = engine.detail(added.id);
        if (detail instanceof ElysiaStatus) {
          return detail;
        }
        if (detail.storageIssue || detail.files.some((file) => file.progress !== 1)) {
          return problem(409, {
            detail:
              "The source files changed while creating the torrent. Create it again before seeding",
          });
        }
        const resumed = yield* Effect.tryPromise(() => engine.resume(added.id));
        if (resumed instanceof ElysiaStatus) {
          return resumed;
        }
        reservation.committed = true;
        return { ok: true };
      }),
    (reservation) =>
      Effect.gen(function* () {
        if (reservation.committed || reservation.added instanceof ElysiaStatus) {
          return;
        }
        const { id } = reservation.added;
        state.cleanup = yield* Effect.tryPromise(() => engine.remove(id, false)).pipe(Effect.orDie);
      }),
  );
  return state.cleanup instanceof ElysiaStatus ? state.cleanup : result;
});

const inspectSource = Effect.fn("TorrentCreation.inspectSource")(function* (input: string) {
  if (!isAbsolute(input)) {
    return problem(400, { detail: "Choose an absolute file or folder path on this computer" });
  }
  const source = yield* Effect.result(
    Effect.tryPromise(async () => {
      const path = await realpath(input);
      return { info: await lstat(path), path };
    }),
  );
  if (Result.isFailure(source)) {
    return problem(400, { detail: "Unable to read this file or folder" });
  }
  const { path, info } = source.success;
  if (!((info.isFile() || info.isDirectory()) && basename(path))) {
    return problem(400, { detail: "Choose a regular file or a folder" });
  }
  if (info.isDirectory()) {
    const contents = yield* Effect.result(
      Effect.tryPromise(() => readdir(path, { recursive: true, withFileTypes: true })),
    );
    if (Result.isFailure(contents)) {
      return problem(400, { detail: "Unable to read the selected folder" });
    }
    // Sharing only regular files keeps hashing and later verification within the selected tree.
    if (contents.success.some((entry) => !(entry.isFile() || entry.isDirectory()))) {
      return problem(400, { detail: "Choose a folder without symbolic links or special files" });
    }
  }
  return path;
});

const make = Effect.gen(function* () {
  const engine = yield* ZigTorrent;
  const hashing = yield* Semaphore.make(1);

  const create = Effect.fn("TorrentCreation.create")(function* (input: TorrentCreationInput) {
    const trackers = trackerUrls(input.trackers);
    if (trackers instanceof ElysiaStatus) {
      return trackers;
    }
    if (input.private && trackers.length === 0) {
      return problem(400, { detail: "Private torrents need at least one tracker" });
    }
    const path = yield* inspectSource(input.path);
    if (path instanceof ElysiaStatus) {
      return path;
    }
    const generated = yield* Effect.result(
      Effect.tryPromise(() =>
        engine.create_torrent({
          ...(input.comment ? { comment: input.comment } : {}),
          created_by: `Tofu/${version}`,
          path,
          ...(input.pieceSize === "auto" ? {} : { piece_length_bytes: Number(input.pieceSize) }),
          private_torrent: input.private,
          trackers,
        }),
      ).pipe(
        Effect.flatMap((created) =>
          created.error ? Effect.fail(created.error) : Effect.succeed(created.data),
        ),
        hashing.withPermit,
        Effect.uninterruptible,
      ),
    );
    if (Result.isFailure(generated)) {
      return problem(400, {
        detail: "Unable to create the torrent. Check that all files are readable",
      });
    }
    if (generated.success.byteLength > 8 * 1024 * 1024) {
      return problem(400, {
        detail: "The torrent metadata exceeds 8 MiB. Choose a larger piece size",
      });
    }
    return {
      bytes: generated.success,
      directory: dirname(path),
      filename: `${basename(path)}.torrent`,
    };
  });
  return { create };
});

export const torrentCreationLayer = Layer.effect(TorrentCreation, make);
