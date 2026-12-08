/**
 * Minimal transmission-daemon RPC fixture. It implements the subset Tofu uses, including the
 * 409 session-id challenge and optional HTTP Basic authentication, so tests never reach a real
 * daemon.
 */
export interface TransmissionFixture {
  calls: string[];
  deleted: { deleteLocalData: boolean; ids: number[] }[];
  files: { unwanted: number[][]; wanted: number[][] };
  /** Protocols actually served, in order; the 409 challenge is not counted. */
  served: ("jsonrpc" | "legacy")[];
  torrents: Record<string, unknown>[];
  url: string;
  [Symbol.dispose]: () => void;
}

interface FixtureOptions {
  /** `jsonrpc-reject` advertises JSON-RPC 2.0 but rejects every method with -32601. */
  mode?: "jsonrpc" | "jsonrpc-reject" | "legacy";
  password?: string;
  username?: string;
}

const PARAMETER_KEYS: Record<string, string> = {
  alt_speed_enabled: "alt-speed-enabled",
  delete_local_data: "delete-local-data",
  download_dir: "download-dir",
  files_unwanted: "files-unwanted",
  files_wanted: "files-wanted",
  idle_seeding_limit: "idle-seeding-limit",
  idle_seeding_limit_enabled: "idle-seeding-limit-enabled",
  peer_limit_global: "peer-limit-global",
  peer_limit_per_torrent: "peer-limit-per-torrent",
  seed_ratio_limit: "seedRatioLimit",
  seed_ratio_limited: "seedRatioLimited",
  speed_limit_down: "speed-limit-down",
  speed_limit_down_enabled: "speed-limit-down-enabled",
  speed_limit_up: "speed-limit-up",
  speed_limit_up_enabled: "speed-limit-up-enabled",
};

function snakeKey(key: string) {
  return key.replaceAll("-", "_").replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
}

function snakeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(snakeValue);
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [snakeKey(key), snakeValue(entry)]),
    );
  }
  return value;
}

function legacyParameters(parameters: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(parameters).map(([key, value]) => [PARAMETER_KEYS[key] ?? key, value]),
  );
}

const SESSION = {
  "alt-speed-enabled": false,
  "download-dir": "/downloads",
  "idle-seeding-limit": 30,
  "idle-seeding-limit-enabled": false,
  "peer-limit-global": 1000,
  "peer-limit-per-torrent": 50,
  "rpc-version": 15,
  seedRatioLimit: 2,
  seedRatioLimited: false,
  "speed-limit-down": 0,
  "speed-limit-down-enabled": false,
  "speed-limit-up": 0,
  "speed-limit-up-enabled": false,
  version: "2.83 (30)",
};

function torrent(id: number, status: number) {
  return {
    addedDate: 1_700_000_000,
    bandwidthPriority: 0,
    comment: "Fixture comment",
    creator: "Fixture",
    dateCreated: 1_699_000_000,
    doneDate: status === 6 ? 1_700_000_100 : 0,
    downloadDir: "/downloads",
    downloadedEver: 250,
    downloadLimit: 0,
    downloadLimited: false,
    error: 0,
    errorString: "",
    eta: status === 4 ? 120 : -1,
    fileStats: [
      { priority: 0, wanted: true },
      { priority: 0, wanted: true },
    ],
    files: [
      { bytesCompleted: 250, length: 1000, name: "example.bin" },
      { bytesCompleted: 0, length: 500, name: "extra.bin" },
    ],
    hashString: `${id}`.padStart(40, "b"),
    honorsSessionLimits: true,
    id,
    isFinished: status === 6,
    isPrivate: false,
    magnetLink: `magnet:?xt=urn:btih:${id}`.padEnd(60, "0"),
    name: `Example ${id}`,
    peers: [
      {
        address: "203.0.113.5:51413",
        clientName: "Transmission 2.83",
        isDownloadingFrom: true,
        isEncrypted: true,
        isIncoming: false,
        isUploadingTo: false,
        peerIsChoked: false,
        peerIsInterested: true,
        port: 51_413,
        progress: 0.5,
        rateToClient: 2048,
        rateToPeer: 0,
      },
    ],
    peersConnected: 2,
    peersGettingFromUs: 0,
    peersSendingToUs: 2,
    percentDone: 0.25,
    pieceCount: 2,
    pieceSize: 1024,
    queuePosition: 0,
    rateDownload: 1024,
    rateUpload: 0,
    secondsDownloading: 3600,
    secondsSeeding: 0,
    seedIdleLimit: 30,
    seedIdleMode: 0,
    seedRatioLimit: 2,
    seedRatioMode: 0,
    sizeWhenDone: 1500,
    status,
    totalSize: 1500,
    trackerStats: [
      {
        announce: "udp://tracker.example:1337",
        id: 0,
        lastAnnounceResult: "Success",
        lastAnnounceSucceeded: true,
        leecherCount: 1,
        seederCount: 4,
        tier: 0,
      },
    ],
    trackers: [{ announce: "udp://tracker.example:1337", id: 0, tier: 0 }],
    uploadedEver: 0,
    uploadLimit: 0,
    uploadLimited: false,
    uploadRatio: -1,
  };
}

function applyFileSelection(item: Record<string, unknown>, wanted: number[], unwanted: number[]) {
  const stats = item.fileStats as { wanted: boolean }[];
  for (const index of wanted) {
    if (stats[index]) {
      stats[index].wanted = true;
    }
  }
  for (const index of unwanted) {
    if (stats[index]) {
      stats[index].wanted = false;
    }
  }
}

function selectedIds(args: Record<string, unknown>) {
  return Array.isArray(args.ids) ? (args.ids as number[]) : [];
}

export function transmissionServer(options: FixtureOptions = {}): TransmissionFixture {
  const session: Record<string, unknown> = { ...SESSION };
  const torrents: Record<string, unknown>[] = [torrent(1, 4)];
  const calls: string[] = [];
  const deleted: { deleteLocalData: boolean; ids: number[] }[] = [];
  const files: { unwanted: number[][]; wanted: number[][] } = { unwanted: [], wanted: [] };
  const served: ("jsonrpc" | "legacy")[] = [];
  const sessionId = crypto.randomUUID();
  let nextId = 2;
  const expected =
    options.username === undefined && options.password === undefined
      ? null
      : `Basic ${Buffer.from(
          `${options.username ?? ""}:${options.password ?? ""}`,
          "utf8",
        ).toString("base64")}`;

  function setStatus(args: Record<string, unknown>, status: number) {
    const ids = selectedIds(args);
    for (const item of torrents) {
      if (ids.includes(item.id as number)) {
        item.status = status;
      }
    }
    return {};
  }

  function add(args: Record<string, unknown>) {
    const id = nextId;
    nextId += 1;
    const added = torrent(id, args.paused === true ? 0 : 4);
    torrents.push(added);
    return { "torrent-added": { hashString: added.hashString, id, name: added.name } };
  }

  function get(args: Record<string, unknown>) {
    const ids = selectedIds(args);
    return {
      torrents:
        ids.length === 0 ? torrents : torrents.filter((item) => ids.includes(item.id as number)),
    };
  }

  function remove(args: Record<string, unknown>) {
    const ids = selectedIds(args);
    deleted.push({ deleteLocalData: args["delete-local-data"] === true, ids });
    for (const id of ids) {
      const index = torrents.findIndex((item) => item.id === id);
      if (index >= 0) {
        torrents.splice(index, 1);
      }
    }
    return {};
  }

  const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
    "session-get": () => session,
    "session-set": (args) => {
      Object.assign(session, args);
      return {};
    },
    "session-stats": () => ({
      activeTorrentCount: torrents.filter((item) => item.status !== 0).length,
      downloadSpeed: 1024,
      pausedTorrentCount: torrents.filter((item) => item.status === 0).length,
      torrentCount: torrents.length,
      uploadSpeed: 0,
    }),
    "torrent-add": add,
    "torrent-get": get,
    "torrent-reannounce": () => ({}),
    "torrent-remove": remove,
    "torrent-set": (args) => {
      const wanted = (args["files-wanted"] as number[] | undefined) ?? [];
      const unwanted = (args["files-unwanted"] as number[] | undefined) ?? [];
      files.wanted.push(wanted);
      files.unwanted.push(unwanted);
      const ids = selectedIds(args);
      for (const item of torrents) {
        if (ids.includes(item.id as number)) {
          applyFileSelection(item, wanted, unwanted);
        }
      }
      return {};
    },
    "torrent-start": (args) => setStatus(args, 4),
    "torrent-start-now": (args) => setStatus(args, 4),
    "torrent-stop": (args) => setStatus(args, 0),
    "torrent-verify": () => ({}),
  };

  const server = Bun.serve({
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: The fixture mirrors the protocol branches under test.
    fetch: async (request) => {
      if (expected !== null && request.headers.get("authorization") !== expected) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (request.headers.get("x-transmission-session-id") !== sessionId) {
        const headers: Record<string, string> = { "x-transmission-session-id": sessionId };
        if ((options.mode ?? "legacy") !== "legacy") {
          headers["x-transmission-rpc-version"] = "6.0.0";
        }
        return new Response("Conflict", { headers, status: 409 });
      }
      const body = (await request.json()) as {
        arguments?: Record<string, unknown>;
        id?: number;
        jsonrpc?: string;
        method: string;
        params?: Record<string, unknown>;
      };
      const jsonRpc = body.jsonrpc === "2.0";
      served.push(jsonRpc ? "jsonrpc" : "legacy");
      if (jsonRpc && options.mode === "jsonrpc-reject") {
        return Response.json({
          error: { code: -32_601, message: "Method not found" },
          id: body.id,
          jsonrpc: "2.0",
        });
      }
      const method = jsonRpc ? body.method.replaceAll("_", "-") : body.method;
      const args = jsonRpc ? legacyParameters(body.params ?? {}) : (body.arguments ?? {});
      calls.push(method);
      const handler = handlers[method];
      if (handler === undefined) {
        return Response.json(
          jsonRpc
            ? { error: { code: -32_601, message: "Method not found" }, id: body.id, jsonrpc: "2.0" }
            : { result: "method not recognized" },
        );
      }
      const result = handler(args);
      return Response.json(
        jsonRpc
          ? { id: body.id, jsonrpc: "2.0", result: snakeValue(result) }
          : { arguments: result, result: "success" },
      );
    },
    hostname: "127.0.0.1",
    port: 0,
  });

  return {
    calls,
    deleted,
    files,
    served,
    torrents,
    url: `http://127.0.0.1:${server.port}`,
    [Symbol.dispose]: () => server.stop(true),
  };
}
