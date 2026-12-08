import { problem } from "elysia";

/** Credentials and address of one Transmission RPC daemon. */
export interface TransmissionEndpoint {
  origin: string;
  password: string | null;
  rpcPath: string;
  username: string | null;
}

/** Per-endpoint RPC session: the CSRF id and the protocol the daemon negotiated. */
export interface TransmissionSession {
  id: string;
  protocol: "legacy" | "jsonrpc";
}

export type TransmissionSessions = Map<string, TransmissionSession>;

type RpcFailure =
  | ReturnType<typeof problem<401, { readonly detail: string }>>
  | ReturnType<typeof problem<403, { readonly detail: string }>>
  | ReturnType<typeof problem<409, { readonly detail: string }>>
  | ReturnType<typeof problem<502, { readonly detail: string }>>;

/** Transmission 4.1 (RPC semver 6.0.0) added JSON-RPC 2.0 and snake_case strings. */
const JSON_RPC_MAJOR = 6;

function snake(name: string) {
  return name.replaceAll("-", "_").replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
}

function camel(name: string) {
  return name.replace(/_(?<letter>[a-z])/gu, (_match, letter: string) => letter.toUpperCase());
}

function snakeParameters(parameters: object | undefined) {
  if (parameters === undefined) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(parameters).map(([key, value]) => [
      snake(key),
      key === "fields" && Array.isArray(value) ? value.map((field) => snake(String(field))) : value,
    ]),
  );
}

function camelValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(camelValue);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [camel(key), camelValue(entry)]),
    );
  }
  return value;
}

function normalizeSession(value: unknown) {
  const raw = (value ?? {}) as Record<string, unknown>;
  return {
    "alt-speed-enabled": raw.alt_speed_enabled,
    "download-dir": raw.download_dir,
    "idle-seeding-limit": raw.idle_seeding_limit,
    "idle-seeding-limit-enabled": raw.idle_seeding_limit_enabled,
    "peer-limit-global": raw.peer_limit_global,
    "peer-limit-per-torrent": raw.peer_limit_per_torrent,
    "rpc-version": raw.rpc_version,
    "speed-limit-down": raw.speed_limit_down,
    "speed-limit-down-enabled": raw.speed_limit_down_enabled,
    "speed-limit-up": raw.speed_limit_up,
    "speed-limit-up-enabled": raw.speed_limit_up_enabled,
    seedRatioLimit: raw.seed_ratio_limit,
    seedRatioLimited: raw.seed_ratio_limited,
    version: raw.version,
  };
}

function normalizeResult(method: string, value: unknown) {
  if (method === "session-get") {
    return normalizeSession(value);
  }
  if (method === "torrent-get") {
    const torrents = (value as { torrents?: unknown[] } | null)?.torrents ?? [];
    return { torrents: torrents.map((torrent) => camelValue(torrent)) };
  }
  if (method === "torrent-add") {
    const raw = (value ?? {}) as Record<string, unknown>;
    return {
      "torrent-added": raw.torrent_added === undefined ? undefined : camelValue(raw.torrent_added),
      "torrent-duplicate":
        raw.torrent_duplicate === undefined ? undefined : camelValue(raw.torrent_duplicate),
    };
  }
  return camelValue(value);
}

function jsonRpcSupported(headers: Headers) {
  const version = headers.get("x-transmission-rpc-version");
  if (version === null) {
    return false;
  }
  const major = Number.parseInt(version, 10);
  return Number.isFinite(major) && major >= JSON_RPC_MAJOR;
}

function authorization(endpoint: TransmissionEndpoint) {
  if (endpoint.username === null) {
    return null;
  }
  const credentials = `${endpoint.username}:${endpoint.password ?? ""}`;
  return `Basic ${Buffer.from(credentials, "utf8").toString("base64")}`;
}

/**
 * Sends one RPC call, negotiating JSON-RPC 2.0 through the 409 challenge header and falling back
 * to the legacy protocol when the daemon (or a specific method) does not support it.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Protocol negotiation keeps the challenge, status and payload branches together.
export async function transmissionRequest<Result>(
  sessions: TransmissionSessions,
  endpoint: TransmissionEndpoint,
  method: string,
  parameters: object | undefined,
  signal: AbortSignal,
): Promise<Result | RpcFailure> {
  const key = `${endpoint.origin}${endpoint.rpcPath}`;
  const url = `${endpoint.origin}${endpoint.rpcPath}`;
  const encoded = authorization(endpoint);
  let session = sessions.get(key);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (encoded !== null) {
      headers.authorization = encoded;
    }
    if (session !== undefined) {
      headers["x-transmission-session-id"] = session.id;
    }
    const jsonRpc = session?.protocol === "jsonrpc";
    // biome-ignore lint/performance/noAwaitInLoops: The challenge retry must reuse the same session state.
    const response = await fetch(url, {
      body: JSON.stringify(
        jsonRpc
          ? {
              id: 1,
              jsonrpc: "2.0",
              method: snake(method),
              params: snakeParameters(parameters),
            }
          : { arguments: parameters ?? {}, method },
      ),
      headers,
      method: "POST",
      signal,
    });

    if (response.status === 409) {
      const id = response.headers.get("x-transmission-session-id");
      if (id === null) {
        return problem(502, { detail: "Transmission did not return an RPC session id" });
      }
      session = { id, protocol: jsonRpcSupported(response.headers) ? "jsonrpc" : "legacy" };
      sessions.set(key, session);
      continue;
    }
    if (response.status === 401) {
      return problem(401, { detail: "Transmission rejected these credentials" });
    }
    if (response.status === 403) {
      return problem(403, {
        detail: "Transmission refused this request; check its RPC whitelist",
      });
    }
    if (!response.ok) {
      return problem(502, { detail: `Transmission answered HTTP ${response.status}` });
    }

    if (jsonRpc) {
      const payload = (await response.json()) as {
        error?: { code?: number; message?: string };
        result?: unknown;
      };
      if (payload.error !== undefined) {
        if (payload.error.code === -32_601 && session !== undefined) {
          // The daemon advertises JSON-RPC but rejects this method; retry in legacy format.
          session = { id: session.id, protocol: "legacy" };
          sessions.set(key, session);
          continue;
        }
        return problem(502, {
          detail: payload.error.message ?? "Transmission rejected the request",
        });
      }
      return normalizeResult(method, payload.result) as Result;
    }

    const payload = (await response.json()) as { arguments?: Result; result?: string };
    if (payload.result !== "success") {
      if (payload.result === "duplicate torrent") {
        return problem(409, { detail: "This torrent is already in Transmission" });
      }
      return problem(502, {
        detail: payload.result ?? "Transmission rejected the request",
      });
    }
    return (payload.arguments ?? ({} as Result)) as Result;
  }

  return problem(502, { detail: "Transmission kept rejecting the RPC session" });
}
