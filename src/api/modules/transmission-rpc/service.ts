import { basename, dirname, isAbsolute, resolve } from "node:path";

import { eq } from "drizzle-orm";
import { Context, Effect, Layer, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import parseTorrent from "parse-torrent";
import * as v from "valibot";

import { transmissionRpcTorrents } from "../../../db/schema";
import { Database } from "../../lib/db";
import { randomToken } from "../access/helpers/tokens";
import type { Caller } from "../access/service";
import { StorageRoots } from "../destinations/services/storage-roots";
import type { Entry } from "../torrents/helpers/entries";
import { recordedFile, storagePath, storedFile } from "../torrents/helpers/storage-paths";
import type { FileStats } from "../torrents/helpers/types";
import { TorrentClient } from "../torrents/service";
import { rpcTorrent } from "./helpers/torrent";
import type { TorrentAddArguments, TorrentSetArguments } from "./model";
import { rpcRequestSchema } from "./model";

export class TransmissionRpc extends Context.Service<
  TransmissionRpc,
  Effect.Success<typeof make>
>()("tofu/transmission-rpc") {}

type Member = Exclude<Caller, { kind: "anonymous" }>;

function ownsFile(entry: Entry, file: FileStats, path: string, inode: number) {
  const recorded = entry.storageFiles.find((item) => item.path === file.path);
  if (recorded?.complete) {
    return recordedFile(entry, file.path, path);
  }
  if (recorded) {
    return recorded.ino === inode;
  }
  const { completedAt, storageIssue } = entry.detail;
  return completedAt === null && storageIssue === null && (file.downloaded ?? 0) > 0;
}

async function replacedFile(entry: Entry) {
  for (const file of entry.detail.files) {
    const path = storagePath(entry.detail.savePath, file.path);
    if (path instanceof ElysiaStatus) {
      return path;
    }
    // biome-ignore lint/performance/noAwaitInLoops: Stop at the first file that is not the torrent's own.
    const stored = await storedFile(path);
    if (
      stored &&
      !(stored.isFile() && (stored.size === 0 || ownsFile(entry, file, path, stored.ino)))
    ) {
      return problem(409, {
        detail: "A downloaded file was replaced or changed. Check this torrent in Tofu",
      });
    }
  }
}

const make = Effect.gen(function* () {
  const db = yield* Database;
  const torrents = yield* TorrentClient;
  const storageRoots = yield* StorageRoots;

  function ownEntry(id: string, addedAt: number | undefined) {
    const entry = torrents.get(id);
    return entry instanceof ElysiaStatus || entry.detail.addedAt !== addedAt ? null : entry;
  }

  function owned(id: string) {
    const row = db
      .select()
      .from(transmissionRpcTorrents)
      .where(eq(transmissionRpcTorrents.torrentId, id))
      .get();
    return ownEntry(id, row?.addedAt);
  }

  function session() {
    const { downloadPath, seeding } = torrents.settings();
    return {
      "download-dir": downloadPath,
      "idle-seeding-limit": 0,
      "idle-seeding-limit-enabled": false,
      "rpc-version": 17,
      "rpc-version-minimum": 14,
      seedRatioLimit: Math.max(0, seeding.ratio),
      seedRatioLimited: seeding.ratio >= 0,
      version: "4.0.6 (Tofu)",
    };
  }

  function list(ids: string[] | undefined, fields: string[] | undefined) {
    const { seeding } = torrents.settings();
    const rows = db.select().from(transmissionRpcTorrents).all();
    return {
      torrents: rows.flatMap(({ addedAt, torrentId }) => {
        if ((ids && !ids.includes(torrentId)) || !ownEntry(torrentId, addedAt)) {
          return [];
        }
        const detail = torrents.detail(torrentId);
        if (detail instanceof ElysiaStatus) {
          return [];
        }
        const torrent = Object.entries(rpcTorrent(detail, seeding));
        return [
          Object.fromEntries(fields ? torrent.filter(([name]) => fields.includes(name)) : torrent),
        ];
      }),
    };
  }

  const target = Effect.fn("TransmissionRpc.target")(function* (folder: string | undefined) {
    if (folder === undefined) {
      return { destinationId: "default" };
    }
    if (!isAbsolute(folder)) {
      return problem(400, { detail: "The download folder must be an absolute path" });
    }
    const downloadPath = resolve(folder);
    const { destinations } = torrents.snapshot(null, false);
    const existing =
      destinations.find((item) => resolve(item.downloadPath) === downloadPath) ??
      (dirname(downloadPath) === resolve(torrents.settings().downloadPath)
        ? destinations.find((item) => item.name === basename(downloadPath))
        : undefined);
    if (existing) {
      return { destinationId: existing.id };
    }
    const allowed = yield* Effect.result(storageRoots.contains(downloadPath));
    if (Result.isFailure(allowed) || !allowed.success) {
      return problem(403, { detail: "This folder is outside Tofu's storage locations" });
    }
    return { downloadPath };
  });

  const register = Effect.fn("TransmissionRpc.register")(function* (
    id: string,
    source: string | Uint8Array,
    input: TorrentAddArguments,
  ) {
    const destination = yield* target(input["download-dir"]);
    if (destination instanceof ElysiaStatus) {
      return destination;
    }
    const added = yield* Effect.promise(() =>
      torrents.add(source, { ...destination, paused: input.paused }),
    );
    if (added instanceof ElysiaStatus) {
      return added;
    }
    const entry = torrents.get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const { addedAt } = entry.detail;
    db.insert(transmissionRpcTorrents)
      .values({ addedAt, torrentId: id })
      .onConflictDoUpdate({ set: { addedAt }, target: transmissionRpcTorrents.torrentId })
      .run();
  });

  const add = Effect.fn("TransmissionRpc.add")(function* (input: TorrentAddArguments) {
    if ((input.filename === undefined) === (input.metainfo === undefined)) {
      return problem(400, { detail: "Send either a magnet link or a torrent file" });
    }
    const source = input.filename ?? new Uint8Array(Buffer.from(input.metainfo ?? "", "base64"));
    const parsed = yield* Effect.result(Effect.tryPromise(() => parseTorrent(source)));
    if (Result.isFailure(parsed)) {
      return problem(400, {
        detail: "Invalid magnet link or .torrent file (BitTorrent v1 required)",
      });
    }
    const { infoHash: id, name } = parsed.success;
    const duplicate = owned(id) !== null;
    const refused = duplicate ? undefined : yield* register(id, source, input);
    if (refused) {
      return refused;
    }
    const labelled = yield* Effect.promise(() =>
      torrents.editTags(id, { add: input.labels, remove: [] }),
    );
    if (labelled instanceof ElysiaStatus) {
      return labelled;
    }
    return {
      [duplicate ? "torrent-duplicate" : "torrent-added"]: { hashString: id, name: name ?? id },
    };
  });

  const update = Effect.fn("TransmissionRpc.update")(function* (
    { detail }: Entry,
    { labels, seedIdleLimit, seedRatioLimit }: TorrentSetArguments,
  ) {
    if (labels) {
      const labelled = yield* Effect.promise(() =>
        torrents.editTags(detail.id, { add: labels, remove: detail.tags }),
      );
      if (labelled instanceof ElysiaStatus) {
        return labelled;
      }
    }
    if (seedIdleLimit === undefined && seedRatioLimit === undefined) {
      return;
    }
    const seeding = {
      ...detail.seeding,
      minutes: seedIdleLimit ?? detail.seeding.minutes,
      ratio: seedRatioLimit ?? detail.seeding.ratio,
    };
    return yield* Effect.promise(() => torrents.updateOptions(detail.id, { seeding }));
  });

  const remove = Effect.fn("TransmissionRpc.remove")(function* (
    entry: Entry,
    deleteFiles: boolean,
  ) {
    const { id } = entry.detail;
    if (deleteFiles) {
      torrents.detail(id);
      const replaced = yield* Effect.result(Effect.tryPromise(() => replacedFile(entry)));
      if (Result.isFailure(replaced)) {
        return problem(409, { detail: "Unable to read the downloaded files" });
      }
      if (replaced.success) {
        return replaced.success;
      }
    }
    const removed = yield* Effect.promise(() => torrents.remove(id, deleteFiles));
    if (!(removed instanceof ElysiaStatus)) {
      db.delete(transmissionRpcTorrents).where(eq(transmissionRpcTorrents.torrentId, id)).run();
    }
    return removed;
  });

  const change = Effect.fn("TransmissionRpc.change")(function* <Value, Failure>(
    ids: string[],
    run: (entry: Entry) => Effect.Effect<Value, Failure>,
  ) {
    const entries = ids.map((id) => owned(id));
    if (entries.includes(null)) {
      return problem(404, { detail: "This torrent was not added through this connection" });
    }
    for (const entry of entries) {
      const changed = entry && (yield* run(entry));
      if (changed instanceof ElysiaStatus) {
        return changed;
      }
    }
    return {};
  });

  const call = Effect.fn("TransmissionRpc.call")(function* (input: unknown, caller: Member) {
    const parsed = v.safeParse(rpcRequestSchema, input);
    if (!parsed.success) {
      return problem(400, { detail: parsed.issues[0].message });
    }
    const request = parsed.output;
    switch (request.method) {
      case "session-get":
        return session();
      case "torrent-get":
        return list(request.arguments.ids, request.arguments.fields);
      case "torrent-add":
        return yield* add(request.arguments);
      case "torrent-set": {
        const options = request.arguments;
        return yield* change(options.ids, (entry) => update(entry, options));
      }
      case "queue-move-top":
        return yield* change(request.arguments.ids, ({ detail }) =>
          Effect.promise(() => torrents.moveQueue(detail.id, "top")),
        );
      case "torrent-remove": {
        const { "delete-local-data": deleteFiles, ids } = request.arguments;
        if (deleteFiles && caller.kind === "device" && !caller.device.canDeleteFiles) {
          return problem(403, {
            detail: "Deleting downloaded files is not allowed for this connection",
          });
        }
        return yield* change(ids, (entry) => remove(entry, deleteFiles));
      }
      default:
        return problem(400, { detail: "method name not recognized" });
    }
  });

  return { call, sessionId: randomToken(32) };
});

export const transmissionRpcLayer = Layer.effect(TransmissionRpc, make);
