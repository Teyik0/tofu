import { join } from "node:path";

import type { DesktopContext } from "@teyik0/furin-electrobun/host";
import { Context, Effect, Layer, Result, Semaphore } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { PROTOCOL_MAJOR } from "../../../lib/protocol";
import type { discoverLocalServers } from "../../../native/discovery";
import { instance } from "../../lib/instance";
import type { SavedServer } from "./helpers/catalog";
import { ServerCatalog } from "./helpers/catalog";
import { RemoteThreads } from "./helpers/remote-threads";
import type { NativeServerAction } from "./model";

export class RemoteServers extends Context.Service<RemoteServers, Effect.Success<typeof make>>()(
  "tofu/remote-servers",
) {}

const WHITESPACE = /\s+/u;
const CREDENTIAL_FAILURE = /identity|revoked|expired|Incompatible|cookie/u;
const SERVER_ID = /^[a-f0-9-]{36}$/u;
const LINK_PROTOCOLS = ["tofu:", "tofu-dev:"];
const OFFLINE = "The server is offline. Check its address and network connection";

function nativeOrigin(value: string) {
  const url = URL.parse(value.includes("://") ? value : `https://${value}`);
  if (
    !url ||
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
  ) {
    return problem(400, {
      detail: "Enter an HTTPS server address. Plain HTTP is allowed only for a local tunnel",
    });
  }
  return url.origin;
}

const descriptor = Effect.fnUntraced(function* (origin: string, expected: string | null) {
  const response = yield* Effect.tryPromise({
    catch: (cause) => cause,
    try: () =>
      fetch(`${origin}/.well-known/tofu`, {
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      }),
  });
  if (!response.ok) {
    return problem(502, { detail: "This address is not a Tofu server" });
  }
  const body = (yield* Effect.tryPromise({
    catch: (cause) => cause,
    try: () => response.json(),
  })) as {
    product: string;
    serverId: string;
    name: string;
    protocol: { major: number; minClient: number; maxClient: number };
  };
  if (body.product !== "tofu" || !SERVER_ID.test(body.serverId) || typeof body.name !== "string") {
    return problem(502, { detail: "This address is not a Tofu server" });
  }
  if (expected && body.serverId !== expected) {
    return problem(409, {
      detail: "Server identity changed. No credential was sent. Check the address on the host",
    });
  }
  if (
    body.protocol.major !== PROTOCOL_MAJOR ||
    !(body.protocol.minClient <= PROTOCOL_MAJOR && body.protocol.maxClient >= PROTOCOL_MAJOR)
  ) {
    return problem(409, {
      detail: "Incompatible Tofu version. Update this application or the server",
    });
  }
  return body;
});

const authorized = Effect.fnUntraced(function* (
  origin: string,
  token: string,
  path: string,
  body?: object,
) {
  const response = yield* Effect.tryPromise({
    catch: (cause) => cause,
    try: () =>
      fetch(`${origin}${path}`, {
        body: body ? JSON.stringify(body) : undefined,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body ? { "content-type": "application/json" } : {}),
        },
        method: body ? "POST" : "GET",
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      }),
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      return problem(409, {
        detail: "Access expired or was revoked. Ask the server owner for a new invitation",
      });
    }
    return problem(502, { detail: "The server could not complete this request. Try again" });
  }
  return response;
});

/** Servers saved on this computer: catalog, credentials and their remote thread streams. */
const make = Effect.gen(function* () {
  const catalog = new ServerCatalog(join(instance.dataDir, "native"));
  yield* Effect.tryPromise(() => catalog.read());
  const service = `app.tofu.torrents.servers${instance.profile === "dev" ? ".dev" : ""}`;
  const memory = new Map<string, string>();
  const statuses = new Map<string, string>();
  const opening = new Set<string>();
  const pairing = new Map<string, { nonce: string; at: number }>();
  const lock = yield* Semaphore.make(1);
  let message = "";
  let discovered: Awaited<ReturnType<typeof discoverLocalServers>>["servers"] = [];

  const credential = Effect.fnUntraced(function* (server: SavedServer) {
    if (server.temporary) {
      return memory.get(server.serverId) ?? null;
    }
    return yield* Effect.tryPromise({
      catch: (cause) =>
        new Error(
          "The OS credential store is unavailable or locked. Unlock it or pair with a memory-only connection",
          { cause },
        ),
      try: () => Bun.secrets.get({ name: `${server.serverId}/${server.deviceId}`, service }),
    });
  });
  const threads = new RemoteThreads({ catalog, credential });
  yield* Effect.addFinalizer(() => Effect.promise(() => threads.close()));

  const openSaved = Effect.fnUntraced(function* (
    server: SavedServer,
    desktop: DesktopContext | null,
    resumePath?: string,
  ) {
    if (!desktop) {
      return problem(409, { detail: "Server windows open in the Tofu desktop app" });
    }
    if (opening.has(server.serverId)) {
      return;
    }
    // Reserve the server before the first native call so concurrent opens coalesce.
    opening.add(server.serverId);
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Ordered address fallback and credential admission stay in one boundary.
    return yield* Effect.gen(function* () {
      if (
        yield* Effect.tryPromise({
          catch: (cause) => cause,
          try: () => desktop.native.showServerWindow(server.serverId),
        })
      ) {
        return;
      }
      statuses.set(server.serverId, "Connecting");
      const token = yield* credential(server);
      if (!token) {
        return problem(409, { detail: "This connection has no saved credential. Pair it again" });
      }
      let failure = OFFLINE;
      for (const origin of server.origins) {
        const opened = yield* Effect.result(
          Effect.gen(function* () {
            // Probe public identity before sending any credential to this address.
            const identity = yield* descriptor(origin, server.serverId);
            if (identity instanceof ElysiaStatus) {
              return identity;
            }
            const response = yield* authorized(origin, token, "/api/auth/window-sessions", {});
            if (response instanceof ElysiaStatus) {
              return response;
            }
            const session = (yield* Effect.tryPromise({
              catch: (cause) => cause,
              try: () => response.json(),
            })) as { cookie: string; value: string; expiresAt: number };
            if (!(session.cookie && session.value)) {
              return problem(502, { detail: "This server did not issue a window session" });
            }
            yield* Effect.tryPromise({
              catch: (cause) => cause,
              try: () =>
                desktop.native.openServerWindow({
                  deviceId: server.deviceId,
                  name: server.alias || server.name,
                  origin,
                  path: resumePath ?? "/",
                  serverId: server.serverId,
                  session,
                }),
            });
          }),
        );
        if (Result.isSuccess(opened)) {
          if (!(opened.success instanceof ElysiaStatus)) {
            statuses.set(server.serverId, "Connected");
            return;
          }
          failure = opened.success.response.detail;
        } else if (opened.failure instanceof Error) {
          failure = opened.failure.message;
        }
        if (CREDENTIAL_FAILURE.test(failure)) {
          break;
        }
      }
      return problem(502, { detail: failure });
    }).pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          if (result instanceof ElysiaStatus) {
            statuses.set(server.serverId, result.response.detail);
          }
        }),
      ),
      Effect.tapError((cause) =>
        Effect.sync(() => {
          statuses.set(server.serverId, cause instanceof Error ? cause.message : OFFLINE);
        }),
      ),
      Effect.ensuring(
        Effect.sync(() => {
          opening.delete(server.serverId);
        }),
      ),
    );
  });

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Trusted server commands validate and act in one auditable capability boundary.
  const command = Effect.fnUntraced(function* (
    input: NativeServerAction,
    desktop: DesktopContext | null,
  ) {
    if (input.action === "discover") {
      if (!desktop) {
        return problem(409, { detail: "Discovery runs in the Tofu desktop app" });
      }
      message = "Looking for Tofu servers on this network…";
      const result = yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () => desktop.native.discoverLocalServers(),
      });
      discovered = result.servers;
      message = result.detail;
      return;
    }
    const server = catalog.value.servers.find((candidate) => candidate.serverId === input.id);
    if (input.action === "pair") {
      if (!(input.address && input.label)) {
        return problem(400, { detail: "Enter the server address and this device's name" });
      }
      const origin = nativeOrigin(input.address);
      if (origin instanceof ElysiaStatus) {
        return origin;
      }
      const info = yield* descriptor(origin, null);
      if (info instanceof ElysiaStatus) {
        return info;
      }
      if (catalog.value.servers.some((candidate) => candidate.serverId === info.serverId)) {
        return problem(409, {
          detail: "This server is already saved. Edit its addresses in Details",
        });
      }
      const secret =
        new URLSearchParams(URL.parse(input.address)?.hash.slice(1) ?? "").get("i") ?? undefined;
      const attemptKey = `${origin}:${secret ?? input.code}`;
      let attempt = pairing.get(attemptKey);
      if (!attempt || Date.now() - attempt.at > 120_000) {
        attempt = { at: Date.now(), nonce: crypto.randomUUID() };
        pairing.set(attemptKey, attempt);
      }
      const label = input.label.slice(0, 64);
      const { nonce } = attempt;
      const response = yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () =>
          fetch(`${origin}/api/auth/pair`, {
            body: JSON.stringify({
              code: input.code || undefined,
              kind: "desktop",
              label,
              nonce,
              secret: secret || undefined,
            }),
            headers: { "content-type": "application/json" },
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(10_000),
          }),
      });
      const paired = (yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () => response.json(),
      })) as {
        detail?: string;
        device: { id: string };
        server: { id: string };
        token?: string;
      };
      if (!response.ok) {
        return problem(409, { detail: paired.detail ?? "This invitation was refused" });
      }
      if (!paired.token || paired.server.id !== info.serverId) {
        return problem(409, { detail: "The server identity changed during pairing" });
      }
      const saved: SavedServer = {
        alias: "",
        deviceId: paired.device.id,
        name: info.name,
        origins: [origin],
        serverId: info.serverId,
        temporary: input.temporary === true,
      };
      if (saved.temporary) {
        memory.set(saved.serverId, paired.token);
      } else {
        const value = paired.token;
        yield* Effect.tryPromise({
          catch: (cause) =>
            new Error(
              "The OS credential store is unavailable. Select ‘Keep this connection until Tofu quits’ and retry the same invitation",
              { cause },
            ),
          try: () =>
            Bun.secrets.set({
              name: `${saved.serverId}/${saved.deviceId}`,
              persist: "local",
              service,
              value,
            }),
        });
      }
      catalog.value.servers.push(saved);
      yield* Effect.tryPromise({ catch: (cause) => cause, try: () => catalog.save() });
      pairing.delete(attemptKey);
      threads.start(saved.serverId);
      message = `Connected to ${saved.name}.`;
      // A backend without its native shell keeps the pairing; the window opens from Servers.
      return desktop ? yield* openSaved(saved, desktop) : undefined;
    }
    if (!server) {
      return;
    }
    if (input.action === "open") {
      threads.start(server.serverId);
      return yield* openSaved(server, desktop);
    }
    if (
      input.action === "reconnect" ||
      input.action === "disconnect" ||
      input.action === "forget"
    ) {
      yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () => threads.stop(server.serverId),
      });
    }
    if (input.action === "reconnect" || input.action === "disconnect") {
      if (input.action === "reconnect") {
        threads.start(server.serverId);
      }
      const path = desktop
        ? yield* Effect.tryPromise({
            catch: (cause) => cause,
            try: () => desktop.native.closeServerWindow(server.serverId),
          })
        : null;
      if (input.action === "reconnect") {
        return yield* openSaved(server, desktop, path ?? undefined);
      }
      statuses.set(server.serverId, "Disconnected");
    } else if (input.action === "save-server") {
      const unique = new Set<string>();
      for (const value of (input.origins ?? "").split(WHITESPACE).filter(Boolean)) {
        const origin = nativeOrigin(value);
        if (origin instanceof ElysiaStatus) {
          return origin;
        }
        unique.add(origin);
      }
      const origins = [...unique];
      if (!origins.length || origins.length > 4) {
        return problem(400, { detail: "Enter between one and four HTTPS addresses" });
      }
      const identities = yield* Effect.forEach(
        origins,
        (origin) => descriptor(origin, server.serverId),
        { concurrency: "unbounded" },
      );
      for (const identity of identities) {
        if (identity instanceof ElysiaStatus) {
          return identity;
        }
      }
      yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () => threads.stop(server.serverId),
      });
      server.origins = origins;
      server.alias = (input.alias ?? "").trim().slice(0, 64);
      yield* Effect.tryPromise({ catch: (cause) => cause, try: () => catalog.save() });
      message = "Server details saved on this computer.";
      threads.start(server.serverId);
    } else if (input.action === "forget") {
      const revoked = yield* Effect.result(
        Effect.gen(function* () {
          const token = yield* credential(server);
          const [origin] = server.origins;
          if (!(token && origin)) {
            return false;
          }
          if ((yield* descriptor(origin, server.serverId)) instanceof ElysiaStatus) {
            return false;
          }
          return !(
            (yield* authorized(origin, token, "/api/auth/logout", {})) instanceof ElysiaStatus
          );
        }),
      );
      if (desktop) {
        yield* Effect.tryPromise({
          catch: (cause) => cause,
          try: () => desktop.native.forgetServerWindow(server.serverId, server.deviceId),
        });
      }
      if (!server.temporary) {
        yield* Effect.tryPromise({
          catch: (cause) => cause,
          try: () => Bun.secrets.delete({ name: `${server.serverId}/${server.deviceId}`, service }),
        });
      }
      memory.delete(server.serverId);
      catalog.value.servers = catalog.value.servers.filter(
        (item) => item.serverId !== server.serverId,
      );
      yield* Effect.tryPromise({ catch: (cause) => cause, try: () => catalog.save() });
      message =
        Result.isSuccess(revoked) && revoked.success
          ? "Server forgotten and its device session revoked."
          : "Removed here. Its session could not be revoked; revoke it on the server.";
    }
  });

  const snapshot = Effect.fn("RemoteServers.snapshot")(function* (desktop: DesktopContext | null) {
    const windows = desktop
      ? yield* Effect.tryPromise({
          catch: (cause) => cause,
          try: () => desktop.native.openServerWindows(),
        })
      : [];
    return {
      discovered,
      local: desktop !== null,
      message,
      servers: catalog.value.servers.map((server) => {
        const status = statuses.get(server.serverId) ?? "Saved";
        return {
          ...server,
          // The native shell closes windows on its own; a closed window is a disconnected server.
          status:
            status === "Connected" && !windows.includes(server.serverId) ? "Disconnected" : status,
        };
      }),
    };
  });

  /** Serializes server commands; network, keyring and native failures become 502 responses. */
  const run = Effect.fn("RemoteServers.run")(
    function* (input: NativeServerAction, desktop: DesktopContext | null) {
      message = "";
      const result = yield* Effect.result(
        Effect.gen(function* () {
          const done = yield* command(input, desktop);
          if (done instanceof ElysiaStatus) {
            return done;
          }
          return yield* snapshot(desktop);
        }),
      );
      if (Result.isFailure(result)) {
        const detail =
          result.failure instanceof Error
            ? result.failure.message
            : "Unable to change the desktop server";
        message = detail;
        return problem(502, { detail });
      }
      if (result.success instanceof ElysiaStatus) {
        message = result.success.response.detail;
      }
      return result.success;
    },
    (effect) => lock.withPermits(1)(effect),
  );

  /** Handles pairing and remote AniList sign-in links; false leaves the link to the caller. */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Link validation and the remote sign-in handoff stay in one boundary.
  const open = Effect.fn("RemoteServers.open")(function* (
    address: string,
    desktop: DesktopContext,
  ) {
    const url = URL.parse(address);
    if (!(url && LINK_PROTOCOLS.includes(url.protocol))) {
      return false;
    }
    if (url.hostname === "oauth" && url.pathname === "/anilist") {
      const state = new URLSearchParams(url.hash.slice(1)).get("state");
      const pending = state
        ? yield* Effect.tryPromise({
            catch: (cause) => cause,
            try: () => desktop.native.takeAniListAuthorization(state),
          })
        : null;
      if (!pending) {
        return false;
      }
      const server = catalog.value.servers.find(
        (item) => item.serverId === pending.serverId && item.deviceId === pending.deviceId,
      );
      if (!server || pending.expiresAt < Date.now()) {
        message = "AniList sign-in expired. Start it again from the server.";
      } else {
        const connected = yield* Effect.result(
          Effect.gen(function* () {
            const identity = yield* descriptor(pending.origin, server.serverId);
            if (identity instanceof ElysiaStatus) {
              return identity;
            }
            const token = yield* credential(server);
            if (!token) {
              return problem(409, { detail: "This connection has no credential" });
            }
            return yield* authorized(pending.origin, token, "/api/anilist/oauth/remote-callback", {
              url: address,
            });
          }),
        );
        if (Result.isSuccess(connected) && connected.success instanceof ElysiaStatus) {
          message = connected.success.response.detail;
        } else if (Result.isSuccess(connected)) {
          message = `AniList connected on ${server.name}.`;
        } else {
          message =
            connected.failure instanceof Error
              ? connected.failure.message
              : "Unable to connect AniList";
        }
      }
      yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () => desktop.native.openConnections(),
      });
      return true;
    }
    if (url.hostname === "pair") {
      const server = url.searchParams.get("server");
      const origin = server ? nativeOrigin(server) : null;
      if (origin instanceof ElysiaStatus) {
        return origin;
      }
      const invitation = origin === null ? undefined : `${origin}/pair${url.hash}`;
      yield* Effect.tryPromise({
        catch: (cause) => cause,
        try: () => desktop.native.openConnections(invitation),
      });
      return true;
    }
    return false;
  });

  return { open, run, snapshot, threads };
});

export const remoteServersLayer = Layer.effect(RemoteServers, make);
