import { EventEmitter } from "node:events";
import { dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Context, Effect, Layer, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import type { TorrentAddOptions } from "../torrents/helpers/entries";
import type { ExactStats } from "../torrents/helpers/file-identity";
import { exactStat } from "../torrents/helpers/file-identity";
import { invalidMetainfo, parseMetainfo } from "../torrents/helpers/metainfo";
import { TorrentClient } from "../torrents/service";

export class Openings extends Context.Service<Openings, Effect.Success<typeof make>>()(
  "tofu/desktop-openings",
) {}

interface StagedTorrent {
  opened: OpenedTorrent;
  source: string | Uint8Array;
  sourceFile: { path: string; read: ExactStats } | null;
}

/**
 * Holds magnet links and .torrent files opened from the system until the interface adds or
 * dismisses them. Furin delivers native events in order after application startup.
 */
const make = Effect.gen(function* () {
  const engine = yield* TorrentClient;
  const events = yield* Effect.acquireRelease(
    Effect.sync(() => new EventEmitter<{ change: [] }>()),
    (emitter) => Effect.sync(() => emitter.removeAllListeners()),
  );

  const serviceStaged = new Map<string, StagedTorrent>();
  function serviceList() {
    return [...serviceStaged.values()].map((item) => item.opened);
  }
  const serviceStage = Effect.fn("Openings.stage")(function* (input: string) {
    const url = new URL(input);
    let source: string | Uint8Array;
    let sourceFile: StagedTorrent["sourceFile"] = null;
    if (url.protocol === "magnet:") {
      source = input;
    } else if (url.protocol === "file:") {
      const path = fileURLToPath(url);
      if (extname(path).toLowerCase() !== ".torrent") {
        return problem(400, { detail: "Only .torrent files can be opened" });
      }
      const file = Bun.file(path);
      if (file.size > 8 * 1024 * 1024) {
        return problem(400, { detail: "The torrent file is too large" });
      }
      const read = yield* Effect.promise(() => exactStat(path));
      source = new Uint8Array(yield* Effect.promise(() => file.arrayBuffer()));
      sourceFile = { path, read };
    } else {
      return problem(400, { detail: "Only magnet links and .torrent files can be opened" });
    }
    const parsing = yield* Effect.result(Effect.tryPromise(() => parseMetainfo(source)));
    if (Result.isFailure(parsing)) {
      return invalidMetainfo(parsing.failure);
    }
    const parsed = parsing.success;
    const waiting = [...serviceStaged.values()].find(
      (item) => item.opened.infoHash === parsed.infoHash,
    );
    if (waiting) {
      return waiting.opened;
    }
    const state = engine.snapshot(null, false);
    const existing = state.torrents.find((torrent) => torrent.id === parsed.infoHash);
    const folder = sourceFile === null ? null : resolve(dirname(sourceFile.path));
    const opened: OpenedTorrent = {
      destinationId:
        state.destinations.find((destination) => destination.downloadPath === folder)?.id ?? null,
      existing: existing ? { destinationId: existing.destinationId } : null,
      fileCount: parsed.files?.length ?? null,
      id: crypto.randomUUID(),
      infoHash: parsed.infoHash,
      length: parsed.length ?? null,
      name: [parsed.name].flat()[0] || parsed.infoHash,
    };
    serviceStaged.set(opened.id, { opened, source, sourceFile });
    events.emit("change");
    return opened;
  });
  const serviceAccept = Effect.fn("Openings.accept")(function* (
    id: string,
    options: TorrentAddOptions,
  ) {
    const staged = serviceStaged.get(id);
    if (!staged) {
      return problem(404, { detail: "This torrent is no longer waiting to be added" });
    }
    const result = yield* Effect.promise(() => engine.add(staged.source, options));
    if (result instanceof ElysiaStatus) {
      return result;
    }
    serviceStaged.delete(id);
    events.emit("change");
    const { sourceFile } = staged;
    if (sourceFile === null) {
      return result;
    }
    const destination = engine
      .snapshot(null, false)
      .destinations.find((item) => item.id === (options.destinationId ?? "default"));
    if (!(destination?.deleteTorrentFileAfterAdd ?? engine.settings().deleteTorrentFileAfterAdd)) {
      return result;
    }
    const removed = yield* Effect.result(
      Effect.tryPromise(() => engine.deleteSource(sourceFile.path, sourceFile.read)),
    );
    if (Result.isFailure(removed)) {
      return problem(500, {
        detail: "Torrent added, but the original .torrent file could not be deleted",
      });
    }
    return result;
  });
  function serviceDismiss(id: string) {
    if (!serviceStaged.delete(id)) {
      return problem(404, { detail: "This torrent is no longer waiting to be added" });
    }
    events.emit("change");
    return { ok: true };
  }
  events.setMaxListeners(0);

  return {
    accept: serviceAccept,
    dismiss: serviceDismiss,
    events,
    list: serviceList,
    stage: serviceStage,
  };
});

export const openingsLayer = Layer.effect(Openings, make);

/** A magnet link or .torrent file opened from the system, waiting for the user to add it. */
export interface OpenedTorrent {
  /** Thread whose folder contains the opened file, suggested as its destination. */
  destinationId: string | null;
  /** Set when the torrent is already in the library; it is shown instead of added again. */
  existing: { destinationId: string } | null;
  fileCount: number | null;
  id: string;
  infoHash: string;
  length: number | null;
  name: string;
}
