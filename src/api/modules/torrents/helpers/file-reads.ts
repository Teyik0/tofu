import { once } from "node:events";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import type { EngineContext, Entry } from "./entries";
import { buildDetail, entryStatus } from "./entries";
import { exactLstat, fileIdentity } from "./file-identity";
import type { NativeTorrent as Torrent } from "./native";
import type { TorrentPersistence } from "./persistence";
import type { StorageInspection } from "./storage-inspection";
import { storagePath } from "./storage-paths";
import type { TorrentTransfers } from "./transfers";

/** Validates a playback range request against the torrent state and the file length. */
function rangeFile(entry: Entry, index: number, start: number, end: number) {
  const unchecked = entry.torrent?.waiting && !entry.torrent.ready;
  if (entry.verifying || unchecked || entryStatus(entry) === "checking") {
    return problem(409, {
      detail: "Files are being verified. Try again after verification completes.",
    });
  }
  if (entry.moving) {
    return problem(409, { detail: "Files are being moved. Try again afterward." });
  }
  const { torrent } = entry;
  const stats = buildDetail(entry).files[index];
  if (!stats) {
    return problem(404, { detail: "File not found" });
  }
  if (stats.priority === "skip") {
    return problem(409, {
      detail: "This file is skipped. Set its priority to Normal to play it.",
    });
  }
  if (entry.paused || !torrent?.ready) {
    return problem(409, { detail: "Resume this torrent to play it" });
  }
  const file = torrent.files[index];
  if (!file) {
    return problem(404, { detail: "File not found" });
  }
  if (entry.detail.storageIssue) {
    return problem(409, { detail: entry.detail.storageIssue.message });
  }
  if (
    !(Number.isSafeInteger(start) && Number.isSafeInteger(end)) ||
    start < 0 ||
    end < start ||
    end >= file.length
  ) {
    return problem(416, { detail: "The requested range is outside the file" });
  }
  const path = storagePath(entry.detail.savePath, stats.path);
  if (path instanceof ElysiaStatus) {
    return path;
  }
  return { file, path, torrent };
}

/** The completely downloaded file and its disk path, refused while storage is unusable. */
function readableFile(entry: Entry, index: number) {
  const detail = buildDetail(entry);
  if (detail.status === "checking" || entry.verifying) {
    return problem(409, {
      detail: "Files are being verified. Try again after verification completes.",
    });
  }
  if (entry.moving) {
    return problem(409, { detail: "Files are being moved. Try again afterward." });
  }
  const file = detail.files[index];
  if (!file) {
    return problem(404, { detail: "File not found" });
  }
  if (detail.storageIssue?.paths.includes(file.path)) {
    return problem(detail.storageIssue.kind === "missing-files" ? 404 : 409, {
      detail:
        detail.storageIssue.kind === "missing-files"
          ? `The downloaded file is no longer present : ${file.path}`
          : detail.storageIssue.message,
    });
  }
  if (file.progress !== 1) {
    return problem(409, { detail: "This file has not finished downloading" });
  }
  const path = storagePath(detail.savePath, file.path);
  if (path instanceof ElysiaStatus) {
    return path;
  }
  return { file, path };
}

/** Waits until every piece of the range is verified and flushed, then identifies the file. */
const awaitRange = Effect.fnUntraced(function* (
  torrent: Torrent,
  missing: () => boolean,
  signal: AbortSignal,
  release: () => void,
  path: string,
) {
  while (missing()) {
    yield* Effect.tryPromise({
      catch: (cause) => cause,
      try: () => once(torrent, "verified", { signal }),
    });
  }
  // Each request waits for its own physical cache fence before reading the filesystem.
  yield* Effect.tryPromise(() => torrent.flush(signal, release));
  const identity = yield* Effect.tryPromise({
    catch: (cause) => cause,
    try: () => exactLstat(path),
  });
  return { identity: fileIdentity(identity), path };
});

/** Playback ranges and complete file reads, served from verified data on disk. */
export function fileReads(
  ctx: EngineContext,
  parts: {
    persistence: TorrentPersistence;
    storage: StorageInspection;
    transfers: TorrentTransfers;
  },
) {
  const { state } = ctx;
  const { get } = parts.persistence;
  const { inspectStorage, requestedFileChanged } = parts.storage;
  const { serial } = parts.transfers;

  /** Reserves the pieces ahead of the range for a player, released when it stops reading. */
  function reserveReadAhead(
    id: string,
    index: number,
    torrent: Torrent,
    first: number,
    ahead: number,
  ) {
    const playing = `${id}:${index}`;
    const previous = state.readAhead.get(playing);
    if (previous) {
      clearTimeout(previous.timer);
      previous.release();
    }
    const release = torrent.reserveRange(first, ahead, 20);
    state.readAhead.set(playing, {
      id,
      release,
      // A player that stopped reading gives the bandwidth back to the whole torrent.
      timer: setTimeout(() => {
        release();
        state.readAhead.delete(playing);
      }, 30_000),
    });
    return release;
  }

  async function waitForRange(
    request: string,
    id: string,
    index: number,
    start: number,
    end: number,
  ) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const range = rangeFile(entry, index, start, end);
    if (range instanceof ElysiaStatus) {
      return range;
    }
    entry.lastReadAt = Date.now();
    const { file, path, torrent } = range;
    const first = Math.floor((file.offset + start) / torrent.pieceLength);
    const last = Math.floor((file.offset + end) / torrent.pieceLength);
    const missing = () => {
      for (let piece = first; piece <= last; piece += 1) {
        if (torrent.pieces[piece] !== null) {
          return true;
        }
      }
      return false;
    };
    const fileLast = Math.floor((file.offset + file.length - 1) / torrent.pieceLength);
    // Read ahead in bytes: VLC asks for 1 MiB at a time, and pieces can be 16 KiB to 16 MiB.
    const ahead = Math.min(last + Math.ceil((16 * 1024 * 1024) / torrent.pieceLength), fileLast);
    const release = reserveReadAhead(id, index, torrent, first, ahead);
    const controller = new AbortController();
    state.ranges.set(request, { controller, id });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]);
    // The first request also fetches the end of the file, where containers often keep indexes.
    const tail = start === 0 ? Math.max(first, fileLast - 1) : null;
    const releaseTail = tail === null ? undefined : torrent.reserveRange(tail, fileLast, 15);
    const stopped = () => controller.abort();
    using waiting = new DisposableStack();
    waiting.defer(() => {
      torrent.off("close", stopped);
      releaseTail?.();
      state.ranges.delete(request);
    });
    torrent.once("close", stopped);
    // A cancelled or timed out wait is the expected end of playback; other failures propagate.
    return await Effect.runPromise(
      awaitRange(torrent, missing, signal, release, path).pipe(
        Effect.catchIf(
          () => signal.aborted,
          () =>
            Effect.succeed(
              controller.signal.aborted
                ? problem(499, { detail: "Playback stopped" })
                : problem(504, {
                    detail:
                      "No peer sent this part of the file. Try again when more peers are available.",
                  }),
            ),
        ),
      ),
    );
  }

  async function readFile(id: string, index: number) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    // Each Range request checks only its file; a difference runs the torrent's full inspection.
    if (!(entry.verifying || entry.moving) && (await requestedFileChanged(entry, index))) {
      const inspected = await serial(entry, () => inspectStorage(entry));
      if (inspected instanceof ElysiaStatus) {
        return inspected;
      }
    }
    const readable = readableFile(entry, index);
    if (readable instanceof ElysiaStatus) {
      return readable;
    }
    entry.lastReadAt = Date.now();
    const { file, path } = readable;
    const { torrent } = entry;
    if (torrent?.ready) {
      // A failed native flush means the file cannot be read consistently yet.
      const flushed = await Effect.runPromise(
        Effect.result(Effect.tryPromise(() => torrent.flush())),
      );
      if (Result.isFailure(flushed)) {
        return problem(409, {
          detail: "The file could not be prepared for reading. Resume the torrent and try again.",
        });
      }
    }
    if (!(await Bun.file(path).exists())) {
      return problem(404, { detail: `The downloaded file is no longer present : ${file.path}` });
    }
    const identity = await exactLstat(path);
    return { identity: fileIdentity(identity), name: file.name, path };
  }

  return { waitForRange, readFile };
}
