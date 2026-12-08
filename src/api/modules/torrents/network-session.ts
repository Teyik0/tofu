import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import { createLogger } from "evlog";

import { operationLog } from "../../lib/logger.plugin";
import type { EngineContext } from "./entries";
import type { OpenOptions as TorrentNetworkOptions } from "./native";
import { NativeClient } from "./native";
import { parseTorrentBlocklist, resolveTorrentNetwork, TorrentTransport } from "./network";
import { defaultTorrentNetwork } from "./network-model";
import type { TorrentPersistence } from "./persistence";
import type { TorrentQueue } from "./queue";
import type { EngineTelemetry } from "./telemetry";
import type { TorrentTransfers } from "./transfers";

type ResolvedNetwork = Exclude<
  ReturnType<typeof resolveTorrentNetwork>,
  ElysiaStatus<400, unknown>
>;

const ipv6Brackets = /^\[|\]$/gu;
/** Loopback, private, shared, link-local, multicast and reserved ranges; IPv4-mapped IPv6 included. */
const privateAddresses = new BlockList();
for (const [network, prefix, type] of [
  ["0.0.0.0", 8, "ipv4"],
  ["10.0.0.0", 8, "ipv4"],
  ["100.64.0.0", 10, "ipv4"],
  ["127.0.0.0", 8, "ipv4"],
  ["169.254.0.0", 16, "ipv4"],
  ["172.16.0.0", 12, "ipv4"],
  ["192.0.0.0", 24, "ipv4"],
  ["192.168.0.0", 16, "ipv4"],
  ["198.18.0.0", 15, "ipv4"],
  ["224.0.0.0", 3, "ipv4"],
  ["::", 128, "ipv6"],
  ["::1", 128, "ipv6"],
  ["64:ff9b::", 96, "ipv6"],
  ["fc00::", 7, "ipv6"],
  ["fe80::", 10, "ipv6"],
  ["ff00::", 8, "ipv6"],
] as const) {
  privateAddresses.addSubnet(network, prefix, type);
}

/** Reads a bounded torrent file response, cancelling it once it exceeds 8 MiB. */
async function readTorrentFile(response: Response) {
  if (!response.ok) {
    return problem(400, {
      detail: `The torrent file is inaccessible (HTTP ${response.status})`,
    });
  }
  const reader = response.body?.getReader();
  if (!reader) {
    return new Uint8Array();
  }
  using reading = new DisposableStack();
  reading.defer(() => reader.releaseLock());
  const chunks: Uint8Array[] = [];
  let length = 0;
  // biome-ignore lint/performance/noAwaitInLoops: Read bounded response chunks in order, without buffering an unbounded torrent file.
  for (let item = await reader.read(); !item.done; item = await reader.read()) {
    length += item.value.byteLength;
    if (length > 8 * 1024 * 1024) {
      await reader.cancel();
      return problem(400, { detail: "The torrent file is too large" });
    }
    chunks.push(item.value);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** The torrent network session: native client, transport binding, reconnection and downloads. */
export function networkSession(
  ctx: EngineContext,
  parts: {
    persistence: TorrentPersistence;
    queue: TorrentQueue;
    telemetry: EngineTelemetry;
    transfers: TorrentTransfers;
  },
) {
  const { engine, options: engineOptions, settings: engineSettings, state } = ctx;
  const { config, get } = parts.persistence;
  const { applyBandwidth, reconcileQueue } = parts.queue;
  const { changed } = parts.telemetry;
  const { stop } = parts.transfers;

  /** Creates a native client and resolves once it listens; resources own its teardown. */
  function listen(
    resources: AsyncDisposableStack,
    options: TorrentNetworkOptions,
    signal: AbortSignal,
  ) {
    return new Promise<NativeClient>((resolve, reject) => {
      const candidate = new NativeClient(engine, options);
      resources.defer(async () => {
        // biome-ignore lint/suspicious/noUnnecessaryConditions: Native callbacks change this field after construction.
        if (!candidate.destroyed) {
          await new Promise<void>((done, fail) =>
            candidate.destroy((error) => (error ? fail(error) : done())),
          );
        }
      });
      const cleanup = () => {
        candidate.removeListener("listening", ready);
        candidate.removeListener("snapshot", ready);
        candidate.removeListener("error", failed);
        signal.removeEventListener("abort", aborted);
      };
      const failed = (cause: unknown) => {
        cleanup();
        reject(cause);
      };
      const aborted = () => failed(new Error("Network initialization was cancelled"));
      const ready = () => {
        if (candidate.snapshot.listening) {
          cleanup();
          resolve(candidate);
        }
      };
      candidate.on("error", (error) => {
        const log = createLogger({
          component: "torrent-engine",
          dataDir: engineOptions.dataDir,
          error,
          operation: "client",
        });
        log.setLevel("error");
        log.emit();
        if (state.client === candidate) {
          state.networkError =
            "The torrent network stopped unexpectedly. Reapply network settings to reconnect.";
          changed("state");
        }
      });
      candidate.on("warning", (error) => {
        const log = createLogger({
          component: "torrent-network",
          dataDir: engineOptions.dataDir,
          error,
          operation: "optional-udp",
        });
        log.setLevel("warn");
        log.emit();
      });
      candidate.once("error", failed);
      candidate.on("listening", ready);
      candidate.on("snapshot", ready);
      signal.addEventListener("abort", aborted, { once: true });
      ready();
    });
  }

  async function openNetwork(resolved: ResolvedNetwork) {
    await using resources = new AsyncDisposableStack();
    const connection = new TorrentTransport(resolved);
    resources.defer(() => connection.close());
    const options = { ...engineOptions.network, ...connection.options };
    const bootstrap = await connection.resolveBootstrap(options.dhtBootstrapNodes);
    options.dhtBootstrapNodes = bootstrap.nodes;
    if (bootstrap.failures.length) {
      const { emit, log } = operationLog();
      log.set({
        component: "torrent-network",
        dataDir: engineOptions.dataDir,
        error: bootstrap.failures,
        operation: "bootstrap-dns",
      });
      log.setLevel("warn");
      emit();
    }
    // A native client that cannot listen is a configuration conflict, reported to the caller.
    const opened = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: (signal) => listen(resources, options, signal),
        }).pipe(Effect.timeout(15_000)),
      ),
    );
    if (Result.isFailure(opened)) {
      return problem(409, {
        detail:
          "Unable to initialize the selected torrent network. Check the interface and listening ports.",
      });
    }
    resources.move();
    return { client: opened.success, transport: connection };
  }

  async function closeNetwork() {
    for (const request of state.networkRequests.values()) {
      request.abort();
    }
    state.transport?.close();
    state.transport = null;
    const { client } = state;
    // The session keeps reporting its port until the engine has released the listener.
    using released = new DisposableStack();
    released.defer(() => {
      if (state.client === client) {
        state.client = null;
      }
    });
    if (client && !client.destroyed) {
      await new Promise<void>((resolve, reject) =>
        client.destroy((error) => (error ? reject(error) : resolve())),
      );
    }
    for (const entry of state.entries.values()) {
      if (entry.torrent) {
        entry.unwatch?.();
        entry.torrent = null;
      }
    }
  }

  function connect(opened: { client: NativeClient; transport: TorrentTransport }) {
    state.client = opened.client;
    state.transport = opened.transport;
    state.networkError = null;
    state.appliedDownloadLimit = null;
    state.appliedUploadLimit = null;
  }

  async function reconfigureNetwork(resolved: ResolvedNetwork | null, stoppedReason?: string) {
    if (state.reuseTransition) {
      return problem(409, { detail: "Wait for shared data verification to finish" });
    }
    if (state.networkOperation) {
      return problem(409, { detail: "Wait for the current network change to finish" });
    }
    const reserved = Promise.withResolvers<void>();
    state.networkOperation = reserved.promise;
    using completion = new DisposableStack();
    completion.defer(() => {
      state.networkOperation = null;
      reserved.resolve();
      changed("state");
    });
    let configured = false;
    await using transition = new AsyncDisposableStack();
    transition.defer(async () => {
      if (!configured) {
        state.networkError =
          "Torrent networking stopped during reconfiguration. Reapply the network settings to reconnect.";
        await closeNetwork();
      }
    });
    await Promise.allSettled([
      state.queueOperation,
      state.destinationOperation,
      ...[...state.entries.values()].map((entry) => entry.operation),
    ]);
    await Promise.all([...state.entries.values()].map((entry) => stop(entry)));
    await closeNetwork();
    if (!resolved) {
      state.networkError = stoppedReason ?? "Torrent networking is stopped";
      configured = true;
      return { ok: true };
    }
    const opened = await openNetwork(resolved);
    if (opened instanceof ElysiaStatus) {
      state.networkError = opened.response.detail;
      const previous = resolveTorrentNetwork(engineSettings.network ?? defaultTorrentNetwork);
      if (!(previous instanceof ElysiaStatus)) {
        const restored = await openNetwork(previous);
        if (!(restored instanceof ElysiaStatus)) {
          connect(restored);
          applyBandwidth(Date.now());
          configured = true;
        }
      }
      return opened;
    }
    connect(opened);
    engineSettings.network = resolved.config;
    config("settings", engineSettings);
    applyBandwidth(Date.now());
    configured = true;
    return { ok: true };
  }

  /** Reports a lost binding and reconnects a failed network at most every five seconds. */
  function monitorNetwork(now: number) {
    if (state.networkOperation || state.closed) {
      return;
    }
    const binding = state.transport?.checkBinding();
    if (binding instanceof ElysiaStatus) {
      state.networkError = binding.response.detail;
      state.lastNetworkAttempt = 0;
      changed("state");
    }
    if (!state.networkError || now - state.lastNetworkAttempt < 5000) {
      return;
    }
    state.lastNetworkAttempt = now;
    const resolved = resolveTorrentNetwork(engineSettings.network ?? defaultTorrentNetwork);
    const pending = async () => {
      // The timer boundary reports reconnection failures that have no awaiting caller.
      const reconciled = await Effect.runPromise(
        Effect.result(
          Effect.tryPromise({
            catch: (error) => error,
            try: async () => {
              const changedNetwork = await reconfigureNetwork(
                resolved instanceof ElysiaStatus ? null : resolved,
                state.networkError ?? undefined,
              );
              if (changedNetwork instanceof ElysiaStatus) {
                return changedNetwork;
              }
              return await reconcileQueue();
            },
          }),
        ),
      );
      if (Result.isFailure(reconciled) || reconciled.success instanceof ElysiaStatus) {
        const log = createLogger({
          component: "torrent-network",
          dataDir: engineOptions.dataDir,
          error: Result.isFailure(reconciled) ? reconciled.failure : reconciled.success,
          operation: "reconnect",
        });
        log.setLevel("error");
        log.emit();
      }
    };
    void pending();
  }

  function cancelTorrentFetch(operationId?: string) {
    if (operationId) {
      state.networkRequests.get(operationId)?.abort();
    } else {
      for (const request of state.networkRequests.values()) {
        request.abort();
      }
    }
  }

  /** Rejects host names that resolve to a private address, for remote callers. */
  async function publicHost(hostname: string) {
    // shortcut: the name is resolved once before connecting, so a DNS rebinding between this
    // lookup and the connection is not caught; validate in the transport's lookup to close it.
    const resolved = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise(() =>
          lookup(hostname.replaceAll(ipv6Brackets, ""), { all: true, verbatim: true }),
        ),
      ),
    );
    if (Result.isFailure(resolved)) {
      return problem(400, {
        detail: "Unable to download the torrent file through the configured network",
      });
    }
    if (
      resolved.success.some(({ address, family }) =>
        privateAddresses.check(address, family === 6 ? "ipv6" : "ipv4"),
      )
    ) {
      return problem(403, {
        detail: "Torrent downloads from this device must use a public internet address",
      });
    }
  }

  async function fetchTorrentFile(
    url: string,
    operationId = crypto.randomUUID(),
    publicOnly = false,
  ) {
    const connection = state.transport;
    if (!connection || state.networkError || state.networkOperation) {
      return problem(503, { detail: "Torrent networking is stopped. Check the network settings." });
    }
    if (state.networkRequests.has(operationId)) {
      return problem(409, { detail: "This torrent download is already in progress" });
    }
    const target = URL.parse(url);
    if (!target || (target.protocol !== "http:" && target.protocol !== "https:")) {
      return problem(400, { detail: "Torrent downloads require an HTTP or HTTPS URL" });
    }
    const controller = new AbortController();
    state.networkRequests.set(operationId, controller);
    using cleanup = new DisposableStack();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    cleanup.defer(() => {
      clearTimeout(timeout);
      controller.abort();
      state.networkRequests.delete(operationId);
    });
    if (publicOnly) {
      const denied = await publicHost(target.hostname);
      if (denied instanceof ElysiaStatus) {
        return denied;
      }
    }
    // Network and transfer failures of the external host are reported as an invalid source.
    const downloaded = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: async () =>
            await readTorrentFile(
              await connection.fetch(url, {
                redirect: publicOnly ? "error" : "follow",
                signal: controller.signal,
              }),
            ),
        }),
      ),
    );
    if (Result.isFailure(downloaded)) {
      return problem(400, {
        detail: "Unable to download the torrent file through the configured network",
      });
    }
    return downloaded.success;
  }

  function banPeer(id: string, address: string) {
    const entry = get(id);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const family = isIP(address);
    if (!family) {
      return problem(400, { detail: "Enter an IPv4 or IPv6 address to ban" });
    }
    if (state.networkOperation) {
      return problem(409, {
        detail: "Wait for the network change to finish before banning a peer",
      });
    }
    const network = engineSettings.network ?? defaultTorrentNetwork;
    const blocklist = `${network.blocklist}${network.blocklist ? "\n" : ""}${address}`;
    if (blocklist.length > 2_000_000) {
      return problem(400, {
        detail: "The IP filter is full. Remove entries before banning another peer.",
      });
    }
    const valid = parseTorrentBlocklist(blocklist);
    if (valid instanceof ElysiaStatus) {
      return valid;
    }
    state.transport?.blockAddress(address);
    state.client?.banPeer(address);
    engineSettings.network = { ...network, blocklist };
    config("settings", engineSettings);
    changed("state");
    return { ok: true };
  }

  return {
    banPeer,
    cancelTorrentFetch,
    closeNetwork,
    connect,
    fetchTorrentFile,
    monitorNetwork,
    openNetwork,
    reconfigureNetwork,
  };
}

export type NetworkSession = ReturnType<typeof networkSession>;
