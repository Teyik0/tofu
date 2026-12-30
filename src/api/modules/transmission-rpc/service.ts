import { basename, dirname, isAbsolute, resolve } from "node:path";

import { eq, notInArray } from "drizzle-orm";
import { Context, Effect, Layer, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import * as v from "valibot";

import { operationReceipts, torrentRecords, transmissionRpcTorrents } from "../../../db/schema";
import { Database } from "../../lib/db";
import { logOperation } from "../../lib/logger.plugin";
import { randomToken } from "../access/helpers/tokens";
import type { Caller } from "../access/service";
import { StorageRoots } from "../destinations/services/storage-roots";
import type { Entry } from "../torrents/helpers/entries";
import { invalidMetainfo, parseMetainfo } from "../torrents/helpers/metainfo";
import { seedingGoal } from "../torrents/helpers/policy";
import { foldedPath } from "../torrents/helpers/storage-paths";
import { TorrentClient } from "../torrents/service";
import { rpcTorrent } from "./helpers/torrent";
import type { TorrentAddArguments, TorrentSetArguments } from "./model";
import { rpcRequestSchema } from "./model";

export class TransmissionRpc extends Context.Service<
  TransmissionRpc,
  Effect.Success<typeof make>
>()("tofu/transmission-rpc") {}

type Member = Exclude<Caller, { kind: "anonymous" }>;

const make = Effect.gen(function* () {
  const db = yield* Database;
  const torrents = yield* TorrentClient;
  const storageRoots = yield* StorageRoots;

  db.delete(transmissionRpcTorrents)
    .where(
      notInArray(
        transmissionRpcTorrents.torrentId,
        db.select({ id: torrentRecords.id }).from(torrentRecords),
      ),
    )
    .run();

  const attempt = Effect.fn("TransmissionRpc.attempt")(function* <Value>(
    run: () => Promise<Value>,
  ) {
    const attempted = yield* Effect.result(
      Effect.tryPromise({ catch: (cause) => cause, try: run }),
    );
    if (Result.isSuccess(attempted)) {
      return attempted.success;
    }
    logOperation("error", {
      component: "transmission-rpc",
      error: attempted.failure,
      operation: "change",
    });
    return problem(409, {
      detail: "Tofu could not finish this change. Check that it can write to the download folder",
    });
  });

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
    const settings = torrents.settings();
    const destinations = new Map(
      torrents.snapshot(null, false).destinations.map((item) => [item.id, item]),
    );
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
        const torrent = Object.entries(
          rpcTorrent(detail, seedingGoal(detail, destinations, settings)),
        );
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
      destinations.find(
        (item) => foldedPath(resolve(item.downloadPath)) === foldedPath(downloadPath),
      ) ??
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
    const operationKey = `transmission-rpc:${crypto.randomUUID()}`;
    const added = yield* attempt(() =>
      torrents.add(source, { ...destination, operationKey, paused: input.paused }),
    );
    const receipt = db
      .select()
      .from(operationReceipts)
      .where(eq(operationReceipts.id, operationKey))
      .get();
    const entry = torrents.get(id);
    if (receipt?.completedAt && !(entry instanceof ElysiaStatus)) {
      const { addedAt } = entry.detail;
      if (addedAt <= receipt.completedAt) {
        db.insert(transmissionRpcTorrents)
          .values({ addedAt, torrentId: id })
          .onConflictDoUpdate({ set: { addedAt }, target: transmissionRpcTorrents.torrentId })
          .run();
      }
    }
    db.delete(operationReceipts).where(eq(operationReceipts.id, operationKey)).run();
    return added instanceof ElysiaStatus ? added : undefined;
  });

  const prepare = Effect.fn("TransmissionRpc.prepare")(function* (id: string, labels: string[]) {
    const entry = torrents.get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const { seeding } = entry.detail;
    if (seeding.action === null) {
      const kept = yield* attempt(() =>
        torrents.updateOptions(id, { seeding: { ...seeding, action: "pause" } }),
      );
      if (kept instanceof ElysiaStatus) {
        return kept;
      }
    }
    return yield* attempt(() => torrents.editTags(id, { add: labels, remove: [] }));
  });

  const add = Effect.fn("TransmissionRpc.add")(function* (input: TorrentAddArguments) {
    if ((input.filename === undefined) === (input.metainfo === undefined)) {
      return problem(400, { detail: "Send either a magnet link or a torrent file" });
    }
    const source = input.filename ?? new Uint8Array(Buffer.from(input.metainfo ?? "", "base64"));
    const parsed = yield* Effect.result(
      Effect.tryPromise({ catch: (cause) => cause, try: () => parseMetainfo(source) }),
    );
    if (Result.isFailure(parsed)) {
      return invalidMetainfo(parsed.failure);
    }
    const { infoHash: id, name } = parsed.success;
    const duplicate = owned(id) !== null;
    const refused = duplicate ? undefined : yield* register(id, source, input);
    if (refused) {
      return refused;
    }
    const prepared = yield* prepare(id, input.labels);
    if (prepared instanceof ElysiaStatus) {
      return prepared;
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
      const labelled = yield* attempt(() =>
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
    return yield* attempt(() => torrents.updateOptions(detail.id, { seeding }));
  });

  const change = Effect.fn("TransmissionRpc.change")(function* <Value, Failure>(
    ids: string[],
    run: (entry: Entry) => Effect.Effect<Value, Failure>,
  ) {
    if (ids.some((id) => owned(id) === null)) {
      return problem(404, { detail: "This torrent was not added by Sonarr or Radarr" });
    }
    for (const id of ids) {
      const entry = owned(id);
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
          attempt(() => torrents.moveQueue(detail.id, "top")),
        );
      case "torrent-remove": {
        const { "delete-local-data": deleteFiles, ids } = request.arguments;
        if (deleteFiles && caller.kind === "device" && !caller.device.canDeleteFiles) {
          return problem(403, {
            detail: "Deleting downloaded files is not allowed for this connection",
          });
        }
        return yield* change(ids, ({ detail }) =>
          attempt(() => torrents.remove(detail.id, deleteFiles)),
        );
      }
      default:
        return problem(400, { detail: "method name not recognized" });
    }
  });

  return { call, sessionId: randomToken(32) };
});

export const transmissionRpcLayer = Layer.effect(TransmissionRpc, make);
