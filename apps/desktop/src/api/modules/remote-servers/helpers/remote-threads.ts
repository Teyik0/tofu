import { EventEmitter } from "node:events";

import { treaty } from "@elysia/eden";
import { createSyncClient, furinSync } from "@teyik0/furin/sync/client";
import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";
import { createLogger } from "evlog";

import { PROTOCOL_MAJOR } from "../../../../lib/protocol";
import { torrentReplica } from "../../../../lib/torrent-replica";
import { instance } from "../../../lib/instance";
import { logOperation } from "../../../lib/logger.plugin";
import type { accessRoutesPlugin } from "../../access";
import type { publicDocumentsPlugin } from "../../access/routes/documents";
import type { dashboardPlugin } from "../../dashboard";
import type { torrentPlugin } from "../../torrents";
import type { SavedServer, ServerCatalog } from "./catalog";

interface RemoteThreadsOptions {
  catalog: ServerCatalog;
  credential: (server: SavedServer) => Effect.Effect<string | null, Error>;
}

// Bun accepts authenticated upgrades even when DOM constructor types hide that overload.
const NativeWebSocket = WebSocket as typeof WebSocket & {
  new (url: string, options: Bun.WebSocketOptions): WebSocket;
};

type Opened = Exclude<Awaited<ReturnType<typeof connect>>, { status: number }>;
type RemoteRead = Awaited<ReturnType<RemoteThreads["read"]>>;
type RemoteFailure = Extract<
  RemoteRead | Awaited<ReturnType<RemoteThreads["follow"]>>,
  { status: number }
>;
type RemoteLibrary = Exclude<RemoteRead, RemoteFailure>;

type RemoteConnectionState = { server: RemoteLibrary["server"] } & (
  | { connection: "connecting"; snapshot: null; failure: null }
  | { connection: "ready"; snapshot: RemoteLibrary; failure: null }
  | {
      connection: "offline" | "unauthorized";
      snapshot: null;
      failure: { status: RemoteFailure["status"]; body: RemoteFailure["response"] };
    }
);

/** Opens an authenticated session on the first saved address that proves the server identity. */
async function connect(options: RemoteThreadsOptions, serverId: string, signal: AbortSignal) {
  const server = options.catalog.value.servers.find((candidate) => candidate.serverId === serverId);
  if (!server) {
    return problem(404, { detail: "This server is not saved on this computer" });
  }
  const saved = { ...server, origins: [...server.origins] };
  if (saved.origins.length === 0) {
    return problem(409, { detail: "This server has no saved address" });
  }
  const unavailable = problem(503, { detail: "The server or its saved credential is unavailable" });
  const deadline = performance.now() + 8000;
  for (const [index, origin] of saved.origins.entries()) {
    if (signal.aborted) {
      break;
    }
    // biome-ignore lint/performance/noAwaitInLoops: Each saved address is tried only after the previous attempt failed.
    const attempt = await Effect.runPromise(
      Effect.result(
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keep the ordered identity, protocol and credential checks of one address together.
        Effect.gen(function* () {
          const token = yield* options.credential(server);
          if (!token) {
            return problem(401, { detail: "This connection has no credential. Pair it again" });
          }
          const remaining = Math.floor(deadline - performance.now());
          if (remaining <= 0) {
            return unavailable;
          }
          const timeout = Math.max(1, Math.floor(remaining / (saved.origins.length - index)));
          const request = {
            redirect: "error" as const,
            signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
          };
          const { data: descriptor, error } = yield* Effect.tryPromise({
            catch: (cause) => cause,
            try: () =>
              treaty<typeof publicDocumentsPlugin>(origin, { fetch: request })[
                ".well-known"
              ].tofu.get(),
          });
          if (error) {
            return null;
          }
          if (descriptor?.product !== "tofu" || descriptor.serverId !== server.serverId) {
            return problem(409, { detail: "Server identity changed. No credential was sent" });
          }
          if (
            descriptor.protocol?.major !== PROTOCOL_MAJOR ||
            descriptor.protocol.minClient > PROTOCOL_MAJOR ||
            descriptor.protocol.maxClient < PROTOCOL_MAJOR
          ) {
            return problem(409, { detail: "This server uses an incompatible Tofu version" });
          }
          const windowSession = yield* Effect.tryPromise({
            catch: (cause) => cause,
            try: () =>
              treaty<typeof accessRoutesPlugin>(`${origin}/api`, {
                fetch: request,
                headers: { authorization: `Bearer ${token}` },
              }).auth["window-sessions"].post(),
          });
          if (windowSession.error) {
            if (windowSession.status === 401) {
              return problem(401, { detail: "This connection expired or was revoked" });
            }
            if (windowSession.error.status === 403) {
              return problem(403, { detail: "This connection cannot open a desktop session" });
            }
            return null;
          }
          const headers = {
            cookie: `${windowSession.data.cookie}=${windowSession.data.value}`,
            origin,
          };
          const fetch = { redirect: "error" as const };
          return {
            access: treaty<typeof accessRoutesPlugin>(`${origin}/api`, { fetch, headers }),
            headers,
            library: treaty<typeof dashboardPlugin>(`${origin}/api`, { fetch, headers }).use(
              furinSync,
            ),
            origin,
            server: saved,
            stream: treaty<typeof torrentPlugin>(`${origin}/api`, { fetch, headers }),
          };
        }),
      ),
    );
    if (Result.isSuccess(attempt)) {
      if (attempt.success) {
        return attempt.success;
      }
      continue;
    }
    if (signal.aborted) {
      break;
    }
    logOperation("error", {
      component: "remote-threads",
      context: { serverId },
      dataDir: instance.dataDir,
      error: attempt.failure,
      operation: "open",
    });
  }
  return unavailable;
}

function project<Capabilities>(
  capabilities: Capabilities,
  state: NonNullable<Awaited<ReturnType<Opened["library"]["state"]["get"]>>["data"]>,
) {
  return {
    capabilities,
    server: state.server,
    threads: state.destinations,
    torrents: state.torrents.map(
      ({ destinationId, id, length, name, progress, status, storageIssue }) => ({
        destinationId,
        id,
        length,
        name,
        progress,
        status,
        storageIssue,
      }),
    ),
  };
}

export class RemoteThreads extends EventEmitter {
  readonly #options: RemoteThreadsOptions;
  readonly #states = new Map<string, RemoteConnectionState>();
  readonly #generations = new Map<string, symbol>();
  readonly #subscriptions = new Map<
    string,
    { controller: AbortController; task: Promise<void>; failures: number }
  >();

  constructor(options: RemoteThreadsOptions) {
    super();
    this.#options = options;
  }

  #changed(serverId: string, saved: { deviceId: string; origins: string[] }) {
    const current = this.#options.catalog.value.servers.find(
      (candidate) => candidate.serverId === serverId,
    );
    return (
      !current ||
      JSON.stringify([current.deviceId, current.origins]) !==
        JSON.stringify([saved.deviceId, saved.origins])
    );
  }

  #fail(serverId: string, server: RemoteLibrary["server"], failure: RemoteFailure) {
    this.#states.set(serverId, {
      connection: failure.status === 401 || failure.status === 403 ? "unauthorized" : "offline",
      failure: { body: failure.response, status: failure.status },
      server,
      snapshot: null,
    });
    this.emit("change", serverId);
  }

  start(serverId?: string) {
    for (const server of this.#options.catalog.value.servers) {
      if ((serverId && server.serverId !== serverId) || this.#subscriptions.has(server.serverId)) {
        continue;
      }
      const subscription = {
        controller: new AbortController(),
        failures: 0,
        task: Promise.resolve(),
      };
      this.#subscriptions.set(server.serverId, subscription);
      subscription.task = (async () => {
        const { signal } = subscription.controller;
        const identity = { id: server.serverId, name: server.name };
        while (!signal.aborted) {
          this.#generations.delete(server.serverId);
          this.#states.set(server.serverId, {
            connection: "connecting",
            failure: null,
            server: identity,
            snapshot: null,
          });
          this.emit("change", server.serverId);
          // The subscription task is a background boundary: report failures nobody else observes.
          // biome-ignore lint/performance/noAwaitInLoops: A server must close its current stream before reconnecting.
          const followed = await Effect.runPromise(
            Effect.result(
              Effect.tryPromise({
                catch: (cause) => cause,
                try: () => this.follow(server.serverId, signal),
              }),
            ),
          );
          if (signal.aborted) {
            return;
          }
          let failure: Awaited<ReturnType<RemoteThreads["follow"]>>;
          if (Result.isFailure(followed)) {
            const log = createLogger({
              component: "remote-threads",
              context: { serverId: server.serverId },
              dataDir: instance.dataDir,
              error: followed.failure,
              operation: "follow",
            });
            log.setLevel("error");
            log.emit();
            failure = problem(503, { detail: "The server or its saved credential is unavailable" });
          } else {
            failure = followed.success;
          }
          this.#fail(server.serverId, identity, failure);
          if ([401, 403, 404, 409].includes(failure.status)) {
            return;
          }
          const delay = Math.min(30_000, 1000 * 2 ** Math.min(subscription.failures, 5));
          subscription.failures += 1;
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, delay);
            signal.addEventListener("abort", finish, { once: true });
          });
        }
      })();
    }
  }

  async stop(serverId: string) {
    const subscription = this.#subscriptions.get(serverId);
    this.#subscriptions.delete(serverId);
    this.#generations.delete(serverId);
    subscription?.controller.abort();
    await subscription?.task;
    const state = this.#states.get(serverId);
    if (state) {
      this.#fail(serverId, state.server, problem(502, { detail: "The remote stream ended" }));
    }
  }

  async close() {
    const subscriptions = [...this.#subscriptions.values()];
    this.#subscriptions.clear();
    this.#generations.clear();
    for (const subscription of subscriptions) {
      subscription.controller.abort();
    }
    await Promise.all(subscriptions.map((subscription) => subscription.task));
    this.#states.clear();
  }

  snapshot(serverId: string) {
    const server = this.#options.catalog.value.servers.find(
      (candidate) => candidate.serverId === serverId,
    );
    if (!server) {
      this.#states.delete(serverId);
      this.#generations.delete(serverId);
      return problem(404, { detail: "This server is not saved on this computer" });
    }
    return (
      this.#states.get(serverId) ?? {
        connection: "connecting" as const,
        failure: null,
        server: { id: server.serverId, name: server.name },
        snapshot: null,
      }
    );
  }

  async refresh(serverId: string) {
    if (this.#subscriptions.has(serverId)) {
      return await this.read(serverId);
    }
    const server = this.#options.catalog.value.servers.find(
      (candidate) => candidate.serverId === serverId,
    );
    if (!server) {
      return problem(404, { detail: "This server is not saved on this computer" });
    }
    const identity = { id: server.serverId, name: server.name };
    const configuration = { deviceId: server.deviceId, origins: [...server.origins] };
    const generation = Symbol(serverId);
    // Reserve this refresh before starting asynchronous work.
    this.#generations.set(serverId, generation);
    this.#states.set(serverId, {
      connection: "connecting",
      failure: null,
      server: identity,
      snapshot: null,
    });
    this.emit("change", serverId);
    const result = await this.read(serverId);
    if (this.#changed(serverId, configuration)) {
      return problem(409, { detail: "The saved connection changed during this read" });
    }
    if (this.#generations.get(serverId) !== generation) {
      return result;
    }
    this.#generations.delete(serverId);
    if (result instanceof ElysiaStatus) {
      this.#fail(serverId, identity, result);
      return result;
    }
    this.#states.set(serverId, {
      connection: "ready",
      failure: null,
      server: result.server,
      snapshot: result,
    });
    this.emit("change", serverId);
    return result;
  }

  /** Runs reads in a temporary session that is signed out afterwards, then checks the saved connection. */
  async #signedRead<Reads>(
    serverId: string,
    signal: AbortSignal,
    read: (opened: Opened) => Promise<Reads>,
  ) {
    const opened = await connect(this.#options, serverId, signal);
    if (opened instanceof ElysiaStatus) {
      return opened;
    }
    let reads: Reads;
    let signedOut: Awaited<ReturnType<typeof opened.access.auth.logout.post>> | undefined;
    {
      await using resources = new AsyncDisposableStack();
      resources.defer(async () => {
        signedOut = await opened.access.auth.logout.post(undefined, {
          fetch: { signal: AbortSignal.timeout(2000) },
        });
      });
      reads = await read(opened);
    }
    if (this.#changed(serverId, opened.server)) {
      return problem(409, { detail: "The saved connection changed during this read" });
    }
    return { reads, signedOut };
  }

  async readTorrent(
    serverId: string,
    threadId: string,
    torrentId: string,
    requestSignal: AbortSignal,
  ) {
    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(10_000)]);
    const result = await this.#signedRead(serverId, signal, ({ access, stream }) =>
      Promise.all([
        access.session.get({ fetch: { signal } }),
        stream.torrents({ id: torrentId }).get({ fetch: { signal } }),
      ]),
    );
    if (result instanceof ElysiaStatus) {
      return result;
    }
    const [session, torrent] = result.reads;
    const failure = session.error ?? torrent.error ?? result.signedOut?.error;
    if (failure?.status === 401) {
      return problem(401, { detail: "This connection expired or was revoked" });
    }
    if (failure?.status === 403) {
      return problem(403, { detail: "This connection cannot read this torrent" });
    }
    if (torrent.error?.status === 404) {
      return problem(404, { detail: "This torrent does not exist on this server" });
    }
    if (failure || !session.data || !torrent.data) {
      return problem(502, { detail: "The server could not complete the torrent read" });
    }
    if (session.data.server.id !== serverId) {
      return problem(409, { detail: "The response belongs to another server" });
    }
    if (torrent.data.destinationId !== threadId) {
      return problem(404, { detail: "This torrent does not belong to this thread" });
    }
    return {
      capabilities: session.data.capabilities,
      server: session.data.server,
      torrent: torrent.data,
    };
  }

  async read(serverId: string) {
    const signal = AbortSignal.timeout(10_000);
    const result = await this.#signedRead(serverId, signal, ({ access, library }) =>
      Promise.all([
        access.session.get({ fetch: { signal } }),
        library.state.get({ fetch: { signal }, query: { detail: "false" } }),
      ]),
    );
    if (result instanceof ElysiaStatus) {
      return result;
    }
    const [session, state] = result.reads;
    const failure = session.error ?? state.error ?? result.signedOut?.error;
    if (failure?.status === 401) {
      return problem(401, { detail: "This connection expired or was revoked" });
    }
    if (failure?.status === 403) {
      return problem(403, { detail: "This connection cannot read this server" });
    }
    if (failure || !session.data || !state.data) {
      return problem(502, { detail: "The server could not complete the thread read" });
    }
    if (session.data.server.id !== serverId || state.data.server.id !== serverId) {
      return problem(409, { detail: "The response belongs to another server" });
    }
    return project(session.data.capabilities, state.data);
  }

  async follow(serverId: string, signal: AbortSignal) {
    const opened = await connect(this.#options, serverId, signal);
    if (opened instanceof ElysiaStatus) {
      return opened;
    }
    const { access, headers, library, origin, server } = opened;
    const ended = problem(502, { detail: "The remote stream ended" });
    const changed = problem(409, { detail: "The saved connection changed" });
    const completed = Promise.withResolvers<
      Extract<RemoteRead, { status: number }> | typeof ended | typeof changed
    >();
    let outcome: Awaited<typeof completed.promise>;
    let signedOut: Awaited<ReturnType<typeof access.auth.logout.post>> | undefined;
    {
      await using resources = new AsyncDisposableStack();
      resources.defer(async () => {
        signedOut = await access.auth.logout.post(undefined, {
          fetch: { signal: AbortSignal.timeout(2000) },
        });
      });
      const replica = torrentReplica();
      const client = createSyncClient({
        createWebSocket: (url, socketHeaders) =>
          new NativeWebSocket(url, { headers: Object.fromEntries(socketHeaders) }),
        fetch: { redirect: "error" },
        headers: () => ({ ...headers, ...replica.headers() }),
        url: origin,
      });
      resources.defer(client.close);
      const aborted = () => completed.resolve(ended);
      signal.addEventListener("abort", aborted, { once: true });
      resources.defer(() => signal.removeEventListener("abort", aborted));
      resources.defer(
        client.subscribeConnection(({ status, error, reason }) => {
          if (signal.aborted) {
            return;
          }
          if (status === "unauthorized") {
            completed.resolve(
              error?.status === 403
                ? problem(403, { detail: "This connection cannot read this server" })
                : problem(401, { detail: "This connection expired or was revoked" }),
            );
          } else if (status === "reconnecting") {
            this.#generations.delete(serverId);
            this.#fail(serverId, { id: serverId, name: server.name }, ended);
            if (reason === "network") {
              // The sync client only retries this address; reopen through every saved address.
              completed.resolve(ended);
            }
          }
        }),
      );
      let previous = "";
      resources.defer(
        client.subscribe(
          library.state.get.live({ query: { detail: "false" } }),
          ({ data, error }) => {
            if (signal.aborted) {
              return;
            }
            if (error?.status === 401) {
              completed.resolve(problem(401, { detail: "This connection expired or was revoked" }));
              return;
            }
            if (error?.status === 403) {
              completed.resolve(
                problem(403, { detail: "This connection cannot read this server" }),
              );
              return;
            }
            if (error) {
              completed.resolve(
                problem(502, { detail: "The server could not complete the thread read" }),
              );
              return;
            }
            if (!data) {
              return;
            }
            if (this.#changed(serverId, server)) {
              completed.resolve(changed);
              return;
            }
            if (data.server.id !== serverId || data.viewer?.server.id !== serverId) {
              completed.resolve(problem(409, { detail: "The response belongs to another server" }));
              return;
            }
            const snapshot = project(data.viewer.capabilities, {
              ...data,
              torrents: replica.apply(data),
            });
            const projection = JSON.stringify(snapshot);
            if (projection === previous && this.#states.get(serverId)?.connection === "ready") {
              return;
            }
            previous = projection;
            this.#generations.delete(serverId);
            this.#states.set(serverId, {
              connection: "ready",
              failure: null,
              server: snapshot.server,
              snapshot,
            });
            const subscription = this.#subscriptions.get(serverId);
            if (subscription?.controller.signal === signal) {
              subscription.failures = 0;
            }
            this.emit("change", serverId);
          },
        ),
      );
      if (signal.aborted) {
        completed.resolve(ended);
      }
      outcome = await completed.promise;
    }
    if (
      signedOut?.error &&
      signedOut.status !== 401 &&
      !signal.aborted &&
      ![401, 403, 409].includes(outcome.status)
    ) {
      return problem(502, { detail: "The server could not close the desktop session" });
    }
    return outcome;
  }
}
