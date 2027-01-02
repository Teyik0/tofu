import { eq, sql } from "drizzle-orm";
import { Context, Effect, Layer, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { transmissionServers } from "../../../db/schema";
import { Database } from "../../lib/db";
import { Plugins } from "../plugins/service";
import type { RawSession, RawStats, RawTorrent } from "./helpers/mapping";
import {
  mapSession,
  mapTorrent,
  mapTorrentDetail,
  TORRENT_DETAIL_FIELDS,
  TORRENT_FIELDS,
} from "./helpers/mapping";
import type { TransmissionSessions } from "./helpers/rpc";
import { transmissionRequest } from "./helpers/rpc";
import type {
  TransmissionActionInput,
  TransmissionAddInput,
  TransmissionFilesInput,
  TransmissionLimitsInput,
  TransmissionRemoveInput,
  TransmissionServer,
  TransmissionServerInput,
  TransmissionSession,
  TransmissionState,
  TransmissionTorrentDetail,
} from "./model";

export class Transmission extends Context.Service<
  Transmission,
  {
    readonly add: (
      serverId: string,
      input: TransmissionAddInput,
    ) => Effect.Effect<TransmissionAdded | TransmissionFailure>;
    readonly control: (
      serverId: string,
      input: TransmissionActionInput,
    ) => Effect.Effect<{ readonly ok: true } | TransmissionFailure>;
    readonly detail: (
      serverId: string,
      torrentId: number,
    ) => Effect.Effect<TransmissionTorrentDetail | TransmissionFailure>;
    readonly remove: (
      serverId: string,
      input: TransmissionRemoveInput,
    ) => Effect.Effect<{ readonly ok: true } | TransmissionFailure>;
    readonly removeServer: (
      serverId: string,
    ) => Effect.Effect<{ readonly ok: true } | TransmissionFailure>;
    readonly saveServer: (
      serverId: string | null,
      input: TransmissionServerInput,
    ) => Effect.Effect<TransmissionServer | TransmissionFailure>;
    readonly servers: () => Effect.Effect<TransmissionServer[]>;
    readonly setFiles: (
      serverId: string,
      torrentId: number,
      input: TransmissionFilesInput,
    ) => Effect.Effect<{ readonly ok: true } | TransmissionFailure>;
    readonly setLimits: (
      serverId: string,
      input: TransmissionLimitsInput,
    ) => Effect.Effect<TransmissionSession | TransmissionFailure>;
    readonly state: (serverId: string) => Effect.Effect<TransmissionState | TransmissionFailure>;
  }
>()("tofu/transmission") {}

const REQUEST_TIMEOUT = 10_000;
const TRAILING_SLASHES = /\/+$/u;

type Row = typeof transmissionServers.$inferSelect;

type TransmissionFailure =
  | ReturnType<typeof problem<400, { readonly detail: string }>>
  | ReturnType<typeof problem<401, { readonly detail: string }>>
  | ReturnType<typeof problem<403, { readonly detail: string }>>
  | ReturnType<typeof problem<404, { readonly detail: string }>>
  | ReturnType<typeof problem<409, { readonly detail: string }>>
  | ReturnType<typeof problem<502, { readonly detail: string }>>
  | ReturnType<typeof problem<504, { readonly detail: string }>>;

export interface TransmissionAdded {
  id: number | null;
  infoHash: string;
  name: string;
}

interface RpcAddedTorrent {
  hashString?: string;
  id?: number;
  name?: string;
}

function view(row: Row): TransmissionServer {
  return {
    enabled: row.enabled,
    hasPassword: row.password !== null,
    id: row.id,
    name: row.name,
    origin: row.origin,
    rpcPath: row.rpcPath,
    username: row.username,
  };
}

function isTransmissionFailure(value: unknown): value is TransmissionFailure {
  return value instanceof ElysiaStatus;
}

function transportFailure(cause: unknown): TransmissionFailure {
  if (cause instanceof Error && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
    return problem(504, { detail: "Transmission did not answer in time" });
  }
  return problem(502, { detail: "Transmission could not be reached" });
}

function limitParameters(input: TransmissionLimitsInput) {
  const parameters: Record<string, unknown> = {};
  if (input.altSpeedEnabled !== undefined) {
    parameters["alt-speed-enabled"] = input.altSpeedEnabled;
  }
  if (input.downloadLimit !== undefined) {
    parameters["speed-limit-down"] = input.downloadLimit;
  }
  if (input.downloadLimited !== undefined) {
    parameters["speed-limit-down-enabled"] = input.downloadLimited;
  }
  if (input.idleSeedingLimit !== undefined) {
    parameters["idle-seeding-limit"] = input.idleSeedingLimit;
  }
  if (input.idleSeedingLimitEnabled !== undefined) {
    parameters["idle-seeding-limit-enabled"] = input.idleSeedingLimitEnabled;
  }
  if (input.peerLimitGlobal !== undefined) {
    parameters["peer-limit-global"] = input.peerLimitGlobal;
  }
  if (input.peerLimitPerTorrent !== undefined) {
    parameters["peer-limit-per-torrent"] = input.peerLimitPerTorrent;
  }
  if (input.seedRatioLimit !== undefined) {
    parameters.seedRatioLimit = input.seedRatioLimit;
  }
  if (input.seedRatioLimited !== undefined) {
    parameters.seedRatioLimited = input.seedRatioLimited;
  }
  if (input.uploadLimit !== undefined) {
    parameters["speed-limit-up"] = input.uploadLimit;
  }
  if (input.uploadLimited !== undefined) {
    parameters["speed-limit-up-enabled"] = input.uploadLimited;
  }
  return parameters;
}

function addParameters(input: TransmissionAddInput) {
  const parameters: Record<string, unknown> = { filename: input.source };
  if (input.paused === true) {
    parameters.paused = true;
  }
  if (input.downloadDir) {
    parameters["download-dir"] = input.downloadDir;
  }
  return parameters;
}

function refusedCredentials(
  current: Row | undefined,
  next: Row,
  password: TransmissionServerInput["password"],
) {
  const moved = current?.origin !== next.origin || current.rpcPath !== next.rpcPath;
  if (current?.password && password === undefined && moved) {
    return problem(400, { detail: "Enter the password again when you change the address" });
  }
  if (next.username === null && next.password !== null) {
    return problem(400, { detail: "Transmission credentials need a username" });
  }
  return null;
}

const make = Effect.gen(function* () {
  const db = yield* Database;
  const plugins = yield* Plugins;
  const sessions: TransmissionSessions = new Map();

  function requireServer(serverId: string): Row | TransmissionFailure {
    if (!plugins.plugin("transmission").enabled) {
      return problem(409, { detail: "Enable the Transmission plugin in Settings → Plugins" });
    }
    const row = db
      .select()
      .from(transmissionServers)
      .where(eq(transmissionServers.id, serverId))
      .get();
    if (!row) {
      return problem(404, { detail: "This Transmission server is not configured" });
    }
    if (!row.enabled) {
      return problem(409, { detail: "This Transmission server is disabled" });
    }
    return row;
  }

  const servers = Effect.fn("Transmission.servers")(function* () {
    return yield* Effect.sync(() =>
      db
        .select()
        .from(transmissionServers)
        .orderBy(sql`rowid`)
        .all()
        .map(view),
    );
  });

  const saveServer = Effect.fn("Transmission.saveServer")(function* (
    serverId: string | null,
    input: TransmissionServerInput,
  ) {
    const existing =
      serverId === null
        ? undefined
        : db.select().from(transmissionServers).where(eq(transmissionServers.id, serverId)).get();
    if (serverId !== null && !existing) {
      return problem(404, { detail: "This Transmission server is not configured" });
    }
    const now = Date.now();
    const row: Row = {
      createdAt: existing?.createdAt ?? now,
      enabled: input.enabled ?? existing?.enabled ?? true,
      id: existing?.id ?? crypto.randomUUID(),
      name: input.name,
      origin: input.origin.replace(TRAILING_SLASHES, ""),
      password:
        input.password === undefined ? (existing?.password ?? null) : input.password || null,
      rpcPath: input.rpcPath,
      updatedAt: now,
      username:
        input.username === undefined ? (existing?.username ?? null) : input.username || null,
    };
    const refused = refusedCredentials(existing, row, input.password);
    if (refused) {
      return refused;
    }
    yield* Effect.sync(() => {
      if (existing) {
        db.update(transmissionServers).set(row).where(eq(transmissionServers.id, row.id)).run();
      } else {
        db.insert(transmissionServers).values(row).run();
      }
    });
    sessions.delete(`${row.origin}${row.rpcPath}`);
    return view(row);
  });

  const removeServer = Effect.fn("Transmission.removeServer")(function* (serverId: string) {
    const existing = yield* Effect.sync(() =>
      db.select().from(transmissionServers).where(eq(transmissionServers.id, serverId)).get(),
    );
    if (!existing) {
      return problem(404, { detail: "This Transmission server is not configured" });
    }
    yield* Effect.sync(() => {
      db.delete(transmissionServers).where(eq(transmissionServers.id, serverId)).run();
    });
    sessions.delete(`${existing.origin}${existing.rpcPath}`);
    return { ok: true } as const;
  });

  const state = Effect.fn("Transmission.state")(function* (serverId: string) {
    const server = requireServer(serverId);
    if (isTransmissionFailure(server)) {
      return server;
    }
    const target = {
      origin: server.origin,
      password: server.password,
      rpcPath: server.rpcPath,
      username: server.username,
    };
    const result = yield* Effect.result(
      Effect.tryPromise({
        catch: transportFailure,
        try: async (signal) => {
          const scoped = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
          const [session, stats, torrents] = await Promise.all([
            transmissionRequest<RawSession>(sessions, target, "session-get", undefined, scoped),
            transmissionRequest<RawStats>(sessions, target, "session-stats", undefined, scoped),
            transmissionRequest<{ torrents?: RawTorrent[] }>(
              sessions,
              target,
              "torrent-get",
              { fields: TORRENT_FIELDS },
              scoped,
            ),
          ]);
          for (const response of [session, stats, torrents]) {
            if (isTransmissionFailure(response)) {
              return response;
            }
          }
          return {
            fetchedAt: Date.now(),
            server: view(server),
            session: mapSession(session as RawSession, stats as RawStats),
            torrents: ((torrents as { torrents?: RawTorrent[] }).torrents ?? []).map(mapTorrent),
          } satisfies TransmissionState;
        },
      }),
    );
    if (Result.isFailure(result)) {
      return result.failure;
    }
    return result.success;
  });

  const detail = Effect.fn("Transmission.detail")(function* (serverId: string, torrentId: number) {
    const server = requireServer(serverId);
    if (isTransmissionFailure(server)) {
      return server;
    }
    const target = {
      origin: server.origin,
      password: server.password,
      rpcPath: server.rpcPath,
      username: server.username,
    };
    const result = yield* Effect.result(
      Effect.tryPromise({
        catch: transportFailure,
        try: async (signal) => {
          const payload = await transmissionRequest<{ torrents?: RawTorrent[] }>(
            sessions,
            target,
            "torrent-get",
            { fields: TORRENT_DETAIL_FIELDS, ids: [torrentId] },
            AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
          );
          if (isTransmissionFailure(payload)) {
            return payload;
          }
          const [torrent] = payload.torrents ?? [];
          return torrent ? mapTorrentDetail(torrent) : null;
        },
      }),
    );
    if (Result.isFailure(result)) {
      return result.failure;
    }
    if (result.success === null) {
      return problem(404, { detail: "This torrent does not exist in Transmission" });
    }
    return result.success;
  });

  const methods = {
    reannounce: "torrent-reannounce",
    start: "torrent-start",
    "start-now": "torrent-start-now",
    stop: "torrent-stop",
    verify: "torrent-verify",
  } as const;

  const control = Effect.fn("Transmission.control")(function* (
    serverId: string,
    input: TransmissionActionInput,
  ) {
    const server = requireServer(serverId);
    if (isTransmissionFailure(server)) {
      return server;
    }
    const target = {
      origin: server.origin,
      password: server.password,
      rpcPath: server.rpcPath,
      username: server.username,
    };
    const result = yield* Effect.result(
      Effect.tryPromise({
        catch: transportFailure,
        try: async (signal) => {
          const response = await transmissionRequest(
            sessions,
            target,
            methods[input.action],
            { ids: input.ids },
            AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
          );
          return isTransmissionFailure(response) ? response : null;
        },
      }),
    );
    if (Result.isFailure(result)) {
      return result.failure;
    }
    if (result.success !== null) {
      return result.success;
    }
    return { ok: true } as const;
  });

  const add = Effect.fn("Transmission.add")(function* (
    serverId: string,
    input: TransmissionAddInput,
  ) {
    const server = requireServer(serverId);
    if (isTransmissionFailure(server)) {
      return server;
    }
    const target = {
      origin: server.origin,
      password: server.password,
      rpcPath: server.rpcPath,
      username: server.username,
    };
    const result = yield* Effect.result(
      Effect.tryPromise({
        catch: transportFailure,
        try: async (signal) => {
          const response = await transmissionRequest<{
            "torrent-added"?: RpcAddedTorrent;
            "torrent-duplicate"?: RpcAddedTorrent;
          }>(
            sessions,
            target,
            "torrent-add",
            addParameters(input),
            AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
          );
          return response;
        },
      }),
    );
    if (Result.isFailure(result)) {
      return result.failure;
    }
    if (isTransmissionFailure(result.success)) {
      return result.success;
    }
    const added = result.success["torrent-added"] ?? result.success["torrent-duplicate"];
    return {
      id: added?.id ?? null,
      infoHash: added?.hashString ?? "",
      name: added?.name ?? input.source,
    } satisfies TransmissionAdded;
  });

  const remove = Effect.fn("Transmission.remove")(function* (
    serverId: string,
    input: TransmissionRemoveInput,
  ) {
    const server = requireServer(serverId);
    if (isTransmissionFailure(server)) {
      return server;
    }
    const target = {
      origin: server.origin,
      password: server.password,
      rpcPath: server.rpcPath,
      username: server.username,
    };
    const result = yield* Effect.result(
      Effect.tryPromise({
        catch: transportFailure,
        try: async (signal) => {
          const response = await transmissionRequest(
            sessions,
            target,
            "torrent-remove",
            { "delete-local-data": input.deleteLocalData === true, ids: input.ids },
            AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]),
          );
          return isTransmissionFailure(response) ? response : null;
        },
      }),
    );
    if (Result.isFailure(result)) {
      return result.failure;
    }
    if (result.success !== null) {
      return result.success;
    }
    return { ok: true } as const;
  });

  const setLimits = Effect.fn("Transmission.setLimits")(function* (
    serverId: string,
    input: TransmissionLimitsInput,
  ) {
    const server = requireServer(serverId);
    if (isTransmissionFailure(server)) {
      return server;
    }
    const target = {
      origin: server.origin,
      password: server.password,
      rpcPath: server.rpcPath,
      username: server.username,
    };
    const result = yield* Effect.result(
      Effect.tryPromise({
        catch: transportFailure,
        try: async (signal) => {
          const scoped = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
          const updated = await transmissionRequest(
            sessions,
            target,
            "session-set",
            limitParameters(input),
            scoped,
          );
          if (isTransmissionFailure(updated)) {
            return updated;
          }
          const [session, stats] = await Promise.all([
            transmissionRequest<RawSession>(sessions, target, "session-get", undefined, scoped),
            transmissionRequest<RawStats>(sessions, target, "session-stats", undefined, scoped),
          ]);
          for (const response of [session, stats]) {
            if (isTransmissionFailure(response)) {
              return response;
            }
          }
          return mapSession(session as RawSession, stats as RawStats);
        },
      }),
    );
    if (Result.isFailure(result)) {
      return result.failure;
    }
    if (isTransmissionFailure(result.success)) {
      return result.success;
    }
    return result.success satisfies TransmissionSession;
  });

  const setFiles = Effect.fn("Transmission.setFiles")(function* (
    serverId: string,
    torrentId: number,
    input: TransmissionFilesInput,
  ) {
    const server = requireServer(serverId);
    if (isTransmissionFailure(server)) {
      return server;
    }
    const target = {
      origin: server.origin,
      password: server.password,
      rpcPath: server.rpcPath,
      username: server.username,
    };
    const result = yield* Effect.result(
      Effect.tryPromise({
        catch: transportFailure,
        try: async (signal) => {
          const scoped = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT)]);
          const payload = await transmissionRequest<{ torrents?: RawTorrent[] }>(
            sessions,
            target,
            "torrent-get",
            { fields: ["files"], ids: [torrentId] },
            scoped,
          );
          if (isTransmissionFailure(payload)) {
            return payload;
          }
          const [torrent] = payload.torrents ?? [];
          if (!torrent) {
            return problem(404, { detail: "This torrent does not exist in Transmission" });
          }
          const indexes = (torrent.files ?? []).map((_, index) => index);
          const wanted = new Set(input.wanted);
          const wantedIndices = indexes.filter((index) => wanted.has(index));
          const unwantedIndices = indexes.filter((index) => !wanted.has(index));
          const updated = await transmissionRequest(
            sessions,
            target,
            "torrent-set",
            {
              "files-unwanted": unwantedIndices,
              "files-wanted": wantedIndices,
              ids: [torrentId],
            },
            scoped,
          );
          return isTransmissionFailure(updated) ? updated : ({ ok: true } as const);
        },
      }),
    );
    if (Result.isFailure(result)) {
      return result.failure;
    }
    if (isTransmissionFailure(result.success)) {
      return result.success;
    }
    return result.success;
  });

  return {
    add,
    control,
    detail,
    remove,
    removeServer,
    saveServer,
    servers,
    setFiles,
    setLimits,
    state,
  };
});

export const transmissionLayer = Layer.effect(Transmission, make);
