// biome-ignore-all lint/suspicious/noUnnecessaryConditions: Native callbacks mutate adapter state across asynchronous boundaries; literal field narrowing is unsound here.

import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Socket as UdpSocket } from "node:dgram";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import type { ClientRequestArgs, IncomingMessage } from "node:http";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { BlockList, connect, createServer, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { Readable } from "node:stream";
import { connect as connectTls } from "node:tls";
import { domainToASCII } from "node:url";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { Cause, Effect, Exit } from "effect";
import { ElysiaStatus, problem } from "elysia";
import * as v from "valibot";

import type { OpenOptions } from "./native";
import type { TorrentNetworkConfig } from "./network-model";

const invalidProxyHost = /[\s/@?#]/u;
const filterLines = /\r?\n/u;
const guardianDescription = /^[^:]+:\s*(?=\d{1,3}\.)/u;
const filterRange = /\s*-\s*/u;
const subnetBits = /^\d+$/u;
const ipv4Digits = /^\d{1,3}(?:\.\d{1,3}){3}$/u;
const ipv4Suffix = /\d+\.\d+\.\d+\.\d+$/u;
const tunnelSuccess = /^HTTP\/1\.[01] 2\d\d(?:\s|\r)/u;
const responseDecoders: Record<string, typeof createGunzip> = {
  br: createBrotliDecompress,
  deflate: createInflate,
  gzip: createGunzip,
};
// HTTP agents remove the standard signal before invoking their socket factory.
const connectionSignal = Symbol("tofu.connectionSignal");
type ConnectionOptions = ClientRequestArgs & { [connectionSignal]?: AbortSignal };
// biome-ignore lint/plugin: A resolver response is external data whose extra fields are ignored.
const dnsResponse = v.object({
  // biome-ignore lint/plugin: The resolver decides how many answers it returns and which fields they carry.
  Answer: v.optional(v.array(v.object({ data: v.string(), type: v.number() }))),
  Status: v.number(),
});

function canonicalFilterAddress(value: string) {
  if (!ipv4Digits.test(value)) {
    return value;
  }
  const octets = value.split(".").map(Number);
  return octets.every((octet) => octet <= 255) ? octets.join(".") : value;
}

function canonicalSocketAddress(address: string) {
  if (isIP(address) !== 6 || address.includes("%")) {
    return address;
  }
  const normalized = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  if (!normalized.startsWith("::ffff:")) {
    return normalized;
  }
  const words = normalized
    .slice(7)
    .split(":")
    .map((value) => Number.parseInt(value, 16));
  return `${Math.floor((words[0] ?? 0) / 256)}.${(words[0] ?? 0) % 256}.${Math.floor((words[1] ?? 0) / 256)}.${(words[1] ?? 0) % 256}`;
}

/** Applies the same validated IPv4/IPv6 filter to HTTP and native torrent traffic. */
export class TorrentBlocklist {
  readonly addresses = new BlockList();
  readonly rules: string[] = [];

  contains(address: string) {
    const family = isIP(address);
    return family !== 0 && this.addresses.check(address, family === 6 ? "ipv6" : "ipv4");
  }
}

export const privateAddresses = new TorrentBlocklist();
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
  privateAddresses.addresses.addSubnet(network, prefix, type);
}

export function resolveTorrentNetwork(config: TorrentNetworkConfig) {
  const interfaces = networkInterfaces();
  const candidates = config.bindInterface
    ? interfaces[config.bindInterface]
    : Object.values(interfaces).flatMap((items) => items ?? []);
  if (config.bindInterface && !candidates?.length) {
    return problem(400, { detail: "The selected network interface is unavailable" });
  }
  const selected = config.bindAddress
    ? candidates?.find((candidate) => candidate.address === config.bindAddress)
    : (candidates?.find((candidate) => candidate.family === "IPv4") ?? candidates?.[0]);
  if ((config.bindInterface || config.bindAddress) && !selected) {
    return problem(400, {
      detail: "The selected address is unavailable on this network interface",
    });
  }
  const { proxy } = config;
  if (
    proxy.type !== "none" &&
    (!proxy.host.trim() || proxy.port === 0 || invalidProxyHost.test(proxy.host))
  ) {
    return problem(400, { detail: "Enter a proxy host and a port between 1 and 65535" });
  }
  const blocked = parseTorrentBlocklist(config.blocklist);
  if (blocked instanceof ElysiaStatus) {
    return blocked;
  }
  return {
    address: config.bindInterface || config.bindAddress ? selected?.address : undefined,
    blocked,
    config,
  };
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keep IP range validation and its source-line diagnostics together.
export function parseTorrentBlocklist(text: string) {
  const blocked = new TorrentBlocklist();
  const lines = text.split(filterLines);
  if (lines.length > 25_000) {
    return problem(400, { detail: "The IP filter contains too many entries" });
  }
  for (const [index, original] of lines.entries()) {
    let line = original.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    // eMule lists append a level/description; PeerGuardian prefixes the IPv4 range.
    line = (line.split(",")[0] ?? "").replace(guardianDescription, "").trim();
    const bounds = line.split(filterRange);
    const [start, end] = bounds;
    const subnet = (start ?? "").split("/");
    const [rawAddress, bits] = subnet;
    const address = canonicalFilterAddress(rawAddress ?? "");
    const last = end === undefined ? undefined : canonicalFilterAddress(end);
    const family = isIP(address ?? "");
    if (
      !(address && family) ||
      bounds.length > 2 ||
      subnet.length > 2 ||
      (end !== undefined && (bits !== undefined || isIP(last ?? "") !== family)) ||
      (bits !== undefined && (!subnetBits.test(bits) || Number(bits) > (family === 6 ? 128 : 32)))
    ) {
      return problem(400, { detail: `Invalid IP filter entry on line ${index + 1}` });
    }
    const parsed = Effect.runSync(
      Effect.result(
        Effect.try(() => {
          const type = family === 6 ? "ipv6" : "ipv4";
          if (end !== undefined) {
            blocked.addresses.addRange(address, last ?? end, type);
          } else if (bits === undefined) {
            blocked.addresses.addAddress(address, type);
          } else {
            blocked.addresses.addSubnet(address, Number(bits), type);
          }
        }),
      ),
    );
    if (parsed._tag === "Failure") {
      return problem(400, { detail: `Invalid IP filter range on line ${index + 1}` });
    }
    blocked.rules.push(
      end === undefined
        ? `${address}${bits === undefined ? "" : `/${bits}`}`
        : `${address}-${last}`,
    );
  }
  return blocked;
}

type ResolvedNetwork = Exclude<
  ReturnType<typeof resolveTorrentNetwork>,
  ElysiaStatus<400, unknown>
>;

/** Closes a UDP socket at its native boundary; a socket that already stopped is closed. */
function closeUdp(socket: UdpSocket) {
  const closed = Effect.runSync(Effect.result(Effect.try(() => socket.close())));
  if (
    closed._tag === "Failure" &&
    !(
      closed.failure instanceof Error &&
      "code" in closed.failure &&
      closed.failure.code === "ERR_SOCKET_DGRAM_NOT_RUNNING"
    )
  ) {
    throw closed.failure;
  }
}

function encodeSocksAddress(host: string, port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || host.includes("%")) {
    return new Error("The SOCKS destination address or port is invalid");
  }
  const family = isIP(host);
  let address: Buffer;
  if (family === 4) {
    address = Buffer.from([1, ...host.split(".").map(Number)]);
  } else if (family === 6) {
    const expanded = host.replace(ipv4Suffix, (value) => {
      const octets = Buffer.from(value.split(".").map(Number));
      return `${octets.subarray(0, 2).toString("hex")}:${octets.subarray(2).toString("hex")}`;
    });
    const [left = "", right = ""] = expanded.split("::");
    const head = left ? left.split(":") : [];
    const tail = right ? right.split(":") : [];
    const groups = [
      ...head,
      ...new Array<string>(8 - head.length - tail.length).fill("0"),
      ...tail,
    ];
    address = Buffer.alloc(17);
    address[0] = 4;
    for (const [index, group] of groups.entries()) {
      address.writeUInt16BE(Number.parseInt(group, 16), 1 + index * 2);
    }
  } else {
    const name = Buffer.from(domainToASCII(host));
    if (name.length === 0 || name.length > 255) {
      return new Error("The SOCKS destination hostname is invalid");
    }
    address = Buffer.concat([Buffer.from([3, name.length]), name]);
  }
  const targetPort = Buffer.alloc(2);
  targetPort.writeUInt16BE(port);
  return Buffer.concat([address, targetPort]);
}

function decodeSocksAddress(packet: Buffer, offset: number) {
  const type = packet[offset];
  let host: string;
  let end: number;
  if (type === 1 && packet.length >= offset + 7) {
    host = [...packet.subarray(offset + 1, offset + 5)].join(".");
    end = offset + 5;
  } else if (type === 4 && packet.length >= offset + 19) {
    const groups: string[] = [];
    for (let index = offset + 1; index < offset + 17; index += 2) {
      groups.push(packet.readUInt16BE(index).toString(16));
    }
    host = groups.join(":");
    end = offset + 17;
  } else if (type === 3) {
    const length = packet[offset + 1] ?? 0;
    if (length === 0 || packet.length < offset + length + 4) {
      return;
    }
    host = domainToASCII(packet.toString("utf8", offset + 2, offset + 2 + length));
    if (!host) {
      return;
    }
    end = offset + 2 + length;
  } else {
    return;
  }
  return { end: end + 2, host, port: packet.readUInt16BE(end) };
}

const openTcp = Effect.fn("TorrentTransport.openTcp")(function* (
  host: string,
  port: number,
  localAddress: string | undefined,
  resources?: Set<Socket>,
) {
  return yield* Effect.tryPromise({
    catch: (error) => (error instanceof Error ? error : new Error("The connection failed")),
    try: (signal) =>
      new Promise<Socket>((resolve, reject) => {
        const socket = connect({ host, localAddress, port });
        if (resources) {
          resources.add(socket);
          socket.once("close", () => resources.delete(socket));
        }
        const cleanup = () => {
          socket.removeListener("error", failed);
          socket.removeListener("timeout", timedOut);
          signal.removeEventListener("abort", aborted);
          socket.setTimeout(0);
        };
        const failed = (error: Error) => {
          cleanup();
          socket.destroy();
          reject(error);
        };
        const timedOut = () => failed(new Error("The connection timed out"));
        const aborted = () => failed(new Error("The connection was cancelled"));
        socket.once("error", failed);
        socket.once("timeout", timedOut);
        socket.setTimeout(10_000);
        signal.addEventListener("abort", aborted, { once: true });
        socket.once("connect", () => {
          cleanup();
          resolve(socket);
        });
      }),
  });
});

const proxyTunnel = Effect.fn("TorrentTransport.proxyTunnel")(function* (
  socket: Socket,
  host: string,
  port: number,
  proxy: TorrentNetworkConfig["proxy"],
  command: 1 | 3 = 1,
) {
  return yield* Effect.tryPromise({
    catch: (error) => (error instanceof Error ? error : new Error("The proxy connection failed")),
    try: (signal) =>
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Protocol setup and cleanup share ownership of one socket handshake.
      new Promise<{ socket: Socket; bound?: { host: string; port: number } }>((resolve, reject) => {
        let received = Buffer.alloc(0);
        let stage = "greeting";
        const username = Buffer.from(proxy.username);
        const password = Buffer.from(proxy.password);
        const authenticate = username.length > 0 || password.length > 0;
        const authority = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
        const credentials = proxy.username || proxy.password;
        const authentication = credentials
          ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}\r\n`
          : "";
        const cleanup = () => {
          socket.removeListener("data", data);
          socket.removeListener("error", failed);
          socket.removeListener("end", ended);
          socket.removeListener("close", ended);
          signal.removeEventListener("abort", aborted);
          clearTimeout(timeout);
        };
        const failed = (error: Error) => {
          cleanup();
          socket.destroy();
          reject(error);
        };
        const ended = () => failed(new Error("The proxy closed the connection"));
        const aborted = () => failed(new Error("The proxy connection was cancelled"));
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Decode fragmented HTTP/SOCKS handshake stages before releasing the socket to its caller.
        const data = (chunk: Buffer) => {
          received = Buffer.concat([received, chunk]);
          if (proxy.type === "socks5") {
            if (stage === "greeting") {
              if (received.length < 2) {
                return;
              }
              const [, method] = received;
              if (received[0] !== 5 || !(method === 0 || (method === 2 && authenticate))) {
                failed(new Error("The SOCKS proxy rejected the authentication methods"));
                return;
              }
              received = received.subarray(2);
              stage = method === 2 ? "authentication" : "connection";
              if (method === 2) {
                socket.write(
                  Buffer.concat([
                    Buffer.from([1, username.length]),
                    username,
                    Buffer.from([password.length]),
                    password,
                  ]),
                );
              } else {
                socket.write(destination);
              }
            }
            if (stage === "authentication") {
              if (received.length < 2) {
                return;
              }
              if (received[0] !== 1 || received[1] !== 0) {
                failed(new Error("The SOCKS proxy rejected the credentials"));
                return;
              }
              received = received.subarray(2);
              stage = "connection";
              socket.write(destination);
            }
            if (received.length < 4) {
              return;
            }
            const [, , , type] = received;
            if (
              received[0] !== 5 ||
              received[1] !== 0 ||
              received[2] !== 0 ||
              ![1, 3, 4].includes(type ?? -1)
            ) {
              failed(new Error("The SOCKS proxy refused the connection"));
              return;
            }
            if (type === 3 && received.length < 5) {
              return;
            }
            let length = 7 + (received[4] ?? 0);
            if (type === 1) {
              length = 10;
            } else if (type === 4) {
              length = 22;
            }
            if (received.length < length) {
              return;
            }
            const bound = decodeSocksAddress(received, 3);
            if (!bound) {
              failed(new Error("The SOCKS proxy returned an invalid relay address"));
              return;
            }
            cleanup();
            socket.pause();
            if (received.length > length) {
              socket.unshift(received.subarray(length));
            }
            resolve({ bound, socket });
            return;
          }
          const end = received.indexOf("\r\n\r\n");
          if (end < 0) {
            if (received.length > 16_384) {
              failed(new Error("The proxy response headers are too large"));
            }
            return;
          }
          if (end > 16_384 || !tunnelSuccess.test(received.toString("latin1", 0, end))) {
            failed(new Error("The proxy refused the connection"));
            return;
          }
          cleanup();
          socket.pause();
          if (received.length > end + 4) {
            socket.unshift(received.subarray(end + 4));
          }
          resolve({ socket });
        };
        const timeout = setTimeout(
          () => failed(new Error("The proxy connection timed out")),
          10_000,
        );
        socket.on("data", data);
        socket.once("error", failed);
        socket.once("end", ended);
        socket.once("close", ended);
        signal.addEventListener("abort", aborted, { once: true });
        let destination = Buffer.alloc(0);
        if (proxy.type === "socks5") {
          if (username.length > 255 || password.length > 255) {
            failed(new Error("The SOCKS credentials are invalid"));
            return;
          }
          const address = encodeSocksAddress(host, port);
          if (address instanceof Error) {
            failed(address);
            return;
          }
          destination = Buffer.concat([Buffer.from([5, command, 0]), address]);
          socket.write(Buffer.from(authenticate ? [5, 2, 0, 2] : [5, 1, 0]));
        } else {
          socket.write(
            `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authentication}\r\n`,
          );
        }
      }),
  });
});

/** This adapter owns sockets and HTTP agents; application services own its lifetime. */
export class TorrentTransport {
  readonly options: OpenOptions;
  readonly effective: {
    dht: boolean;
    incoming: boolean;
    lsd: boolean;
    natPmp: boolean;
    natUpnp: boolean;
    udpTrackers: boolean;
    utp: boolean;
    webRtc: boolean;
  };
  private readonly resolved: ResolvedNetwork;
  private readonly httpAgent: HttpAgent;
  private readonly httpsAgent: HttpsAgent;
  private readonly publicHttpAgent: HttpAgent;
  private readonly publicHttpsAgent: HttpsAgent;
  private readonly sockets = new Set<Socket>();
  private readonly httpConnections = new Set<AbortController>();
  private readonly probeControls = new Set<Socket>();
  private readonly bridgeConnections = new Set<Socket>();
  private readonly bridgeOperations = new Set<() => void>();
  private readonly bridgeRelays = new Map<
    Socket,
    { family: 4 | 6; nativePort: number; frontendPort: number; externalPort: number }
  >();
  private readonly bridgeUsername = randomBytes(24).toString("hex");
  private readonly bridgePassword = randomBytes(32).toString("hex");
  private probeResources: DisposableStack | undefined;
  private readonly probeState: { failure?: Error; preparing: boolean; prepared: boolean } = {
    prepared: false,
    preparing: false,
  };
  private closed = false;

  constructor(resolved: ResolvedNetwork) {
    this.resolved = resolved;
    this.httpAgent = new HttpAgent({ keepAlive: true });
    this.httpsAgent = new HttpsAgent({ keepAlive: true });
    this.publicHttpAgent = new HttpAgent({ keepAlive: true });
    this.publicHttpsAgent = new HttpsAgent({ keepAlive: true });
    for (const { agent, publicOnly, secure } of [
      { agent: this.httpAgent, publicOnly: false, secure: false },
      { agent: this.httpsAgent, publicOnly: false, secure: true },
      { agent: this.publicHttpAgent, publicOnly: true, secure: false },
      { agent: this.publicHttpsAgent, publicOnly: true, secure: true },
    ]) {
      agent.createConnection = (options: ConnectionOptions, callback) => {
        if (!callback) {
          throw new Error("The torrent HTTP agent requires a connection callback");
        }
        const host = options.hostname ?? options.host ?? "";
        const controller = new AbortController();
        this.httpConnections.add(controller);
        Effect.runCallback(
          this.open(host, Number(options.port ?? (secure ? 443 : 80)), publicOnly).pipe(
            Effect.flatMap((socket) =>
              Effect.try({
                catch: (cause) => {
                  socket.destroy();
                  return cause instanceof Error
                    ? cause
                    : new Error("The torrent TLS connection failed", { cause });
                },
                // Bun TLS must receive a real socket, after any proxy handshake completes.
                try: () =>
                  secure
                    ? connectTls({
                        host,
                        servername: isIP(host) ? undefined : host,
                        socket,
                      })
                    : socket,
              }),
            ),
          ),
          {
            onExit: (exit) => {
              this.httpConnections.delete(controller);
              if (Exit.isFailure(exit)) {
                const cause = Cause.squash(exit.cause);
                Reflect.apply(callback, agent, [
                  cause instanceof Error
                    ? cause
                    : new Error("The torrent HTTP connection was cancelled", { cause }),
                ]);
                return;
              }
              const socket = exit.value;
              this.sockets.add(socket);
              socket.once("close", () => this.sockets.delete(socket));
              callback(null, socket);
              socket.resume();
            },
            signal: options[connectionSignal]
              ? AbortSignal.any([controller.signal, options[connectionSignal]])
              : controller.signal,
          },
        );
      };
    }
    const { config, address, blocked } = resolved;
    const restricted = config.proxy.type !== "none";
    this.effective = {
      dht: config.proxy.type !== "http" && config.dht,
      incoming: !restricted,
      lsd: !(restricted || address) && config.lsd,
      natPmp: !(restricted || address) && config.natPmp,
      natUpnp: !(restricted || address) && config.natUpnp,
      udpTrackers: config.proxy.type !== "http",
      utp: config.proxy.type !== "http" && config.utp,
      webRtc: !(restricted || address),
    };
    this.options = {
      ...config,
      bindAddress: address,
      blocked: blocked.rules,
      dht: this.effective.dht,
      lsd: this.effective.lsd,
      natPmp: this.effective.natPmp,
      natUpnp: this.effective.natUpnp,
      utp: this.effective.utp,
    };
  }

  checkBinding() {
    if (this.probeState.failure) {
      return problem(409, {
        detail: `The SOCKS UDP association stopped: ${this.probeState.failure.message}`,
      });
    }
    if (this.closed) {
      return problem(409, { detail: "The torrent network transport is closed" });
    }
    const { config, address } = this.resolved;
    if (!address) {
      return { ok: true as const };
    }
    const interfaces = networkInterfaces();
    const candidates = config.bindInterface
      ? (interfaces[config.bindInterface] ?? [])
      : Object.values(interfaces).flatMap((items) => items ?? []);
    if (!candidates.some((candidate) => candidate.address === address)) {
      this.close();
      return problem(409, {
        detail: "The selected network interface disconnected. Torrent traffic has stopped",
      });
    }
    return { ok: true as const };
  }

  readonly prepare = Effect.fn("TorrentTransport.prepare")(function* (this: TorrentTransport) {
    const { config } = this.resolved;
    if (config.proxy.type !== "socks5") {
      return;
    }
    const binding = this.checkBinding();
    if (binding instanceof ElysiaStatus) {
      return yield* Effect.fail(new Error(binding.response.detail));
    }
    if (this.probeState.prepared) {
      return;
    }
    if (this.probeState.preparing) {
      return yield* Effect.fail(
        new Error("The SOCKS UDP association is already being initialized"),
      );
    }
    this.probeState.preparing = true;
    yield* Effect.acquireUseRelease(
      Effect.sync(() => new DisposableStack()),
      (resources) =>
        Effect.gen({ self: this }, function* () {
          yield* this.listenBridge(resources);
          if (this.effective.dht || this.effective.utp) {
            yield* this.prepareProbe(resources);
          }
          this.probeResources = resources.move();
          this.probeState.prepared = true;
        }),
      (resources) => Effect.sync(() => resources.dispose()),
    ).pipe(
      Effect.timeout(15_000),
      Effect.ensuring(
        Effect.sync(() => {
          this.probeState.preparing = false;
        }),
      ),
    );
  });

  private readonly prepareProbe = Effect.fn("TorrentTransport.prepareProbe")(function* (
    this: TorrentTransport,
    resources: DisposableStack,
  ) {
    const { config, address } = this.resolved;
    const control = yield* openTcp(
      config.proxy.host,
      config.proxy.port,
      address,
      this.probeControls,
    );
    resources.defer(() => control.destroy());
    if (this.closed) {
      return yield* Effect.fail(
        new Error("The torrent transport closed during proxy initialization"),
      );
    }
    const local = control.localAddress;
    if (!local) {
      return yield* Effect.fail(new Error("The proxy connection has no local address"));
    }
    const family = isIP(local) === 6 ? 6 : 4;
    const udp = yield* Effect.try(() => createSocket(family === 6 ? "udp6" : "udp4"));
    resources.defer(() => closeUdp(udp));
    const failed = (error: Error) => {
      if (this.closed || this.probeState.failure) {
        return;
      }
      this.probeState.failure = error;
      control.destroy();
    };
    control.once("error", failed);
    control.once("end", () => failed(new Error("The proxy ended its UDP control connection")));
    control.once("close", () => failed(new Error("The proxy closed its UDP control connection")));
    udp.on("error", failed);
    yield* Effect.tryPromise({
      catch: (error) =>
        error instanceof Error ? error : new Error("Unable to bind the proxy UDP source"),
      try: async (signal) => {
        const listening = once(udp, "listening", { signal });
        udp.bind(0, local);
        await listening;
      },
    });
    const localPort = yield* Effect.try(() => udp.address().port);
    const relay = yield* proxyTunnel(
      control,
      family === 6 ? "::" : "0.0.0.0",
      localPort,
      config.proxy,
      3,
    );
    if (!relay.bound?.port) {
      return yield* Effect.fail(new Error("The SOCKS proxy did not allocate a UDP relay"));
    }
    control.on("data", () =>
      failed(new Error("The proxy UDP control connection sent unexpected data")),
    );
    control.resume();
    const valid = this.checkBinding();
    if (valid instanceof ElysiaStatus) {
      return yield* Effect.fail(new Error(valid.response.detail));
    }
  });

  private readonly listenBridge = Effect.fn("TorrentTransport.listenBridge")(function* (
    this: TorrentTransport,
    resources: DisposableStack,
  ) {
    const server = yield* Effect.try(() => {
      const listener = createServer({ allowHalfOpen: true }, (socket) =>
        this.serveBridgeConnection(socket),
      );
      listener.on("error", (error) => {
        if (!this.closed) {
          this.probeState.failure ??= error;
        }
      });
      resources.defer(() => {
        if (listener.listening) {
          listener.close();
        }
      });
      return listener;
    });
    yield* Effect.tryPromise({
      catch: (cause) =>
        cause instanceof Error
          ? cause
          : new Error("Unable to listen for the native SOCKS transport"),
      try: async (signal) => {
        const listening = once(server, "listening", { signal });
        server.listen({ host: "127.0.0.1", port: 0 });
        await listening;
      },
    });
    const address = yield* Effect.try(() => server.address());
    if (!address || typeof address === "string") {
      return yield* Effect.fail(new Error("The native SOCKS transport has no listening address"));
    }
    server.unref();
    this.options.proxy = {
      host: "127.0.0.1",
      password: this.bridgePassword,
      port: address.port,
      type: "socks5",
      username: this.bridgeUsername,
    };
    // Only the bridge owns external sockets; the engine talks to authenticated loopback endpoints.
    this.options.bindAddress = undefined;
  });

  private serveBridgeConnection(frontend: Socket) {
    if (this.closed || this.bridgeConnections.size >= this.resolved.config.maxConnections + 16) {
      frontend.destroy();
      return;
    }
    const resources = new DisposableStack();
    let cancel: (() => void) | undefined;
    let stage = "greeting";
    let received = Buffer.alloc(0);
    this.bridgeConnections.add(frontend);
    frontend.on("error", () => frontend.destroy());
    frontend.once("close", () => {
      this.bridgeConnections.delete(frontend);
      if (cancel) {
        this.bridgeOperations.delete(cancel);
        cancel();
      }
      const closed = Effect.runSync(Effect.result(Effect.try(() => resources.dispose())));
      if (closed._tag === "Failure" && !this.closed) {
        this.probeState.failure = new Error(
          "Unable to release the native SOCKS transport resources",
          { cause: closed.failure },
        );
      }
    });
    frontend.once("end", () => {
      if (stage !== "connected") {
        frontend.destroy();
      }
    });
    frontend.setTimeout(10_000, () => frontend.destroy());
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: One bounded SOCKS parser owns authentication and command handoff.
    const receive = (packet: Buffer) => {
      received = Buffer.concat([received, packet]);
      if (received.length > 16_384) {
        frontend.destroy();
        return;
      }
      if (stage === "greeting") {
        const [, methods] = received;
        if (methods === undefined || received.length < methods + 2) {
          return;
        }
        if (received[0] !== 5 || !received.subarray(2, methods + 2).includes(2)) {
          frontend.end(Buffer.from([5, 255]));
          return;
        }
        received = received.subarray(methods + 2);
        stage = "authentication";
        frontend.write(Buffer.from([5, 2]));
      }
      if (stage === "authentication") {
        const [, userLength] = received;
        if (userLength === undefined || received.length < userLength + 3) {
          return;
        }
        const passwordLength = received[userLength + 2] ?? 0;
        if (received.length < userLength + passwordLength + 3) {
          return;
        }
        const username = received.subarray(2, userLength + 2);
        const password = received.subarray(userLength + 3, userLength + passwordLength + 3);
        if (
          received[0] !== 1 ||
          username.length !== this.bridgeUsername.length ||
          password.length !== this.bridgePassword.length ||
          !timingSafeEqual(username, Buffer.from(this.bridgeUsername)) ||
          !timingSafeEqual(password, Buffer.from(this.bridgePassword))
        ) {
          frontend.end(Buffer.from([1, 1]));
          return;
        }
        received = received.subarray(userLength + passwordLength + 3);
        stage = "command";
        frontend.write(Buffer.from([1, 0]));
      }
      if (stage !== "command" || received.length < 5) {
        return;
      }
      if (received[0] !== 5 || received[2] !== 0 || ![1, 3, 4].includes(received[3] ?? 0)) {
        frontend.destroy();
        return;
      }
      const destination = decodeSocksAddress(received, 3);
      if (!destination) {
        return;
      }
      const [, command] = received;
      if (!(command === 1 || command === 3)) {
        frontend.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]));
        return;
      }
      frontend.removeListener("data", receive);
      frontend.setTimeout(0);
      frontend.pause();
      const trailing = received.subarray(destination.end);
      received = Buffer.alloc(0);
      const operation =
        command === 3
          ? this.associateBridge(frontend, destination, resources)
          : this.open(destination.host, destination.port).pipe(
              Effect.tap((outbound) =>
                Effect.sync(() => {
                  if (frontend.destroyed || this.closed) {
                    outbound.destroy();
                    return;
                  }
                  resources.defer(() => outbound.destroy());
                  stage = "connected";
                  frontend.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 1]));
                  if (trailing.length) {
                    frontend.unshift(trailing);
                  }
                  outbound.once("error", () => frontend.destroy());
                  outbound.once("close", () => {
                    if (!outbound.readableEnded) {
                      frontend.destroy();
                    }
                  });
                  frontend.pipe(outbound);
                  outbound.pipe(frontend);
                }),
              ),
              Effect.asVoid,
            );
      stage = command === 3 ? "associated" : "connecting";
      cancel = Effect.runCallback(
        operation.pipe(
          Effect.timeout(15_000),
          Effect.match({
            onFailure: () => {
              if (cancel) {
                this.bridgeOperations.delete(cancel);
              }
              if (!(frontend.destroyed || this.closed)) {
                frontend.end(Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0]));
              }
            },
            onSuccess: () => {
              if (cancel) {
                this.bridgeOperations.delete(cancel);
              }
            },
          }),
        ),
      );
      this.bridgeOperations.add(cancel);
    };
    frontend.on("data", receive);
  }

  private readonly associateBridge = Effect.fn("TorrentTransport.associateBridge")(function* (
    this: TorrentTransport,
    frontend: Socket,
    request: { host: string; port: number },
    resources: DisposableStack,
  ) {
    const { config, address } = this.resolved;
    const control = yield* openTcp(
      config.proxy.host,
      config.proxy.port,
      address,
      this.probeControls,
    );
    resources.defer(() => control.destroy());
    const local = control.localAddress;
    const remote = control.remoteAddress;
    if (!(local && remote) || frontend.destroyed || this.closed) {
      return yield* Effect.fail(new Error("The native SOCKS association is unavailable"));
    }
    const physicalFamily = isIP(local) === 6 ? 6 : 4;
    const frontendAddress = canonicalSocketAddress(frontend.localAddress ?? "127.0.0.1");
    const nativeAddress = canonicalSocketAddress(frontend.remoteAddress ?? "");
    const frontendFamily = isIP(frontendAddress) === 6 ? 6 : 4;
    const requested = canonicalSocketAddress(request.host);
    if (!(requested === "0.0.0.0" || requested === "::" || requested === nativeAddress)) {
      return yield* Effect.fail(
        new Error("The native SOCKS association requested an invalid client address"),
      );
    }
    const failed = (error: Error) => {
      if (this.closed || frontend.destroyed) {
        return;
      }
      if (this.effective.dht || this.effective.utp) {
        this.probeState.failure ??= error;
      }
      frontend.destroy();
    };
    control.once("error", failed);
    control.once("end", () => failed(new Error("The proxy ended its UDP control connection")));
    control.once("close", () => failed(new Error("The proxy closed its UDP control connection")));
    const physical = yield* Effect.try(() => createSocket(physicalFamily === 6 ? "udp6" : "udp4"));
    resources.defer(() => closeUdp(physical));
    const native = yield* Effect.try(() => createSocket(frontendFamily === 6 ? "udp6" : "udp4"));
    resources.defer(() => closeUdp(native));
    physical.on("error", failed);
    native.on("error", failed);
    yield* Effect.tryPromise({
      catch: (cause) =>
        cause instanceof Error ? cause : new Error("Unable to bind the SOCKS UDP bridge"),
      try: async (signal) => {
        const listeners = [
          once(physical, "listening", { signal }),
          once(native, "listening", { signal }),
        ];
        physical.bind(0, local);
        native.bind(0, frontendAddress);
        await Promise.all(listeners);
      },
    });
    const relay = yield* proxyTunnel(
      control,
      physicalFamily === 6 ? "::" : "0.0.0.0",
      physical.address().port,
      config.proxy,
      3,
    );
    if (!relay.bound?.port) {
      return yield* Effect.fail(new Error("The proxy did not allocate a UDP bridge relay"));
    }
    let relayHost = canonicalSocketAddress(relay.bound.host);
    if (relayHost === "0.0.0.0" || relayHost === "::") {
      relayHost = canonicalSocketAddress(remote);
    }
    if (!isIP(relayHost)) {
      relayHost =
        (yield* Effect.tryPromise(() => this.resolveProxyAddress(relayHost, physicalFamily)))[0] ??
        "";
    }
    if (isIP(relayHost) !== physicalFamily) {
      return yield* Effect.fail(
        new Error("The UDP bridge relay is incompatible with its source address"),
      );
    }
    const relayPort = relay.bound.port;
    resources.defer(() => this.bridgeRelays.delete(frontend));
    let client: { address: string; port: number } | undefined;
    let pending = 0;
    let pendingBytes = 0;
    const forward = (socket: typeof native, packet: Buffer, host: string, port: number) => {
      if (pending >= 256 || pendingBytes + packet.length > 1_048_576) {
        return;
      }
      pending += 1;
      pendingBytes += packet.length;
      const sent = Effect.runSync(
        Effect.result(
          Effect.try(() =>
            socket.send(packet, port, host, (error) => {
              pending -= 1;
              pendingBytes -= packet.length;
              if (error) {
                failed(error);
              }
            }),
          ),
        ),
      );
      if (sent._tag === "Failure") {
        pending -= 1;
        pendingBytes -= packet.length;
        failed(
          sent.failure instanceof Error
            ? sent.failure
            : new Error("Unable to forward a proxied UDP datagram"),
        );
      }
    };
    physical.on("message", (packet, sender) => {
      if (
        !client ||
        frontend.destroyed ||
        this.closed ||
        canonicalSocketAddress(sender.address) !== relayHost ||
        sender.port !== relayPort ||
        packet.length < 10 ||
        packet[0] !== 0 ||
        packet[1] !== 0 ||
        packet[2] !== 0
      ) {
        return;
      }
      const source = decodeSocksAddress(packet, 3);
      if (
        !(source && isIP(source.host)) ||
        source.port === 0 ||
        this.resolved.blocked.contains(canonicalSocketAddress(source.host))
      ) {
        return;
      }
      forward(native, packet, client.address, client.port);
    });
    native.on("message", (packet, sender) => {
      const host = canonicalSocketAddress(sender.address);
      if (
        frontend.destroyed ||
        this.closed ||
        host !== nativeAddress ||
        (request.port !== 0 && sender.port !== request.port) ||
        (client && sender.port !== client.port) ||
        packet.length < 10 ||
        packet.length > 65_507 ||
        packet[0] !== 0 ||
        packet[1] !== 0 ||
        packet[2] !== 0
      ) {
        return;
      }
      const target = decodeSocksAddress(packet, 3);
      if (
        !target ||
        target.port === 0 ||
        target.host.includes("%") ||
        this.resolved.blocked.contains(canonicalSocketAddress(target.host))
      ) {
        return;
      }
      client ??= { address: host, port: sender.port };
      forward(physical, packet, relayHost, relayPort);
    });
    control.on("data", () =>
      failed(new Error("The proxy UDP control connection sent unexpected data")),
    );
    control.resume();
    const bound = native.address();
    const encoded = encodeSocksAddress(frontendAddress, bound.port);
    if (encoded instanceof Error) {
      return yield* Effect.fail(encoded);
    }
    if (frontend.destroyed || this.closed) {
      return yield* Effect.fail(new Error("The native SOCKS association was cancelled"));
    }
    yield* Effect.tryPromise({
      catch: (cause) =>
        cause instanceof Error
          ? cause
          : new Error("Unable to complete the native SOCKS association"),
      try: () =>
        new Promise<void>((resolve, reject) =>
          frontend.write(Buffer.concat([Buffer.from([5, 0, 0]), encoded]), (error) =>
            error ? reject(error) : resolve(),
          ),
        ),
    });
    this.bridgeRelays.set(frontend, {
      externalPort: relayPort,
      family: frontendFamily,
      frontendPort: bound.port,
      nativePort: request.port,
    });
    frontend.resume();
    native.unref();
    physical.unref();
  });

  proxyRelays() {
    return [...this.bridgeRelays.values()];
  }

  blockAddress(address: string) {
    this.resolved.blocked.addresses.addAddress(address, isIP(address) === 6 ? "ipv6" : "ipv4");
    this.resolved.blocked.rules.push(address);
  }

  async resolveBootstrap(nodes?: string) {
    const { config, address } = this.resolved;
    // Without a proxy the engine resolves router names itself and falls back to its default routers.
    if (!this.effective.dht || config.proxy.type === "none") {
      return { failures: [] as unknown[], nodes };
    }
    const hosts = (nodes ?? "dht.libtorrent.org:25401")
      .split(",")
      .filter(Boolean)
      .map((node) => new URL(`udp://${node}`));
    // The DHT listens on the bound family, or on IPv4 when the session binds every interface.
    const family: 4 | 6 = address && isIP(address) === 6 ? 6 : 4;
    const resolved = await Promise.allSettled(
      hosts.map(async (host) => {
        const name = host.hostname.replaceAll("[", "").replaceAll("]", "");
        if (isIP(name)) {
          return isIP(name) === family ? `${host.hostname}:${host.port}` : "";
        }
        // Behind a proxy the engine refuses router names, so they are resolved remotely.
        const addresses = await this.resolveProxyAddress(name, family);
        const result = addresses.find((candidate) => !this.resolved.blocked.contains(candidate));
        return result ? `${family === 6 ? `[${result}]` : result}:${host.port}` : "";
      }),
    );
    return {
      failures: resolved.flatMap((result) => (result.status === "rejected" ? [result.reason] : [])),
      nodes: resolved
        .flatMap((result) => (result.status === "fulfilled" && result.value ? [result.value] : []))
        .join(","),
    };
  }

  private async resolveProxyAddress(name: string, family: 4 | 6) {
    const resolver = new URL(
      this.resolved.config.proxy.dnsResolver ?? "https://cloudflare-dns.com/dns-query",
    );
    resolver.searchParams.set("name", name);
    resolver.searchParams.set("type", family === 6 ? "AAAA" : "A");
    const response = await this.fetch(resolver.href, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!(response.ok && response.body)) {
      await response.body?.cancel();
      throw new Error("The proxy DNS resolver rejected the lookup");
    }
    const reader = response.body.getReader();
    await using reading = new AsyncDisposableStack();
    reading.defer(() => reader.releaseLock());
    reading.defer(async () => {
      await reader.cancel();
    });
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      // biome-ignore lint/performance/noAwaitInLoops: The next response chunk depends on the current stream read.
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > 65_536) {
        throw new Error("The proxy DNS response exceeds 64 KiB");
      }
      chunks.push(value);
    }
    const result = v.safeParse(dnsResponse, JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!result.success || result.output.Status !== 0) {
      throw new Error("The proxy DNS response is invalid");
    }
    return (
      result.output.Answer?.filter(
        (entry) => entry.type === (family === 6 ? 28 : 1) && isIP(entry.data) === family,
      ).map((entry) => entry.data) ?? []
    );
  }

  readonly open = Effect.fn("TorrentTransport.open")(
    (host: string, port: number, publicOnly = false) => {
      const binding = this.checkBinding();
      if (binding instanceof ElysiaStatus) {
        return Effect.fail(new Error(binding.response.detail));
      }
      const denied = (remote: string) =>
        this.resolved.blocked.contains(remote) || (publicOnly && privateAddresses.contains(remote));
      if (denied(host)) {
        return Effect.fail(new Error("The remote address is blocked"));
      }
      const { config, address } = this.resolved;
      return Effect.gen({ self: this }, function* () {
        const { proxy } = config;
        const socket = yield* openTcp(
          proxy.type === "none" ? host : proxy.host,
          proxy.type === "none" ? port : proxy.port,
          address,
        );
        this.sockets.add(socket);
        socket.once("close", () => this.sockets.delete(socket));
        if (proxy.type === "none") {
          if (denied(socket.remoteAddress ?? "")) {
            socket.destroy();
            return yield* Effect.fail(new Error("The remote address is blocked"));
          }
          return socket;
        }
        return yield* proxyTunnel(socket, host, port, proxy).pipe(
          Effect.map((tunnel) => tunnel.socket),
          Effect.onError(() => Effect.sync(() => socket.destroy())),
        );
      });
    },
  );

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Redirect policy, response streaming and socket cancellation share this HTTP boundary.
  readonly fetch = async (url: string, init: RequestInit & { publicOnly?: boolean } = {}) => {
    const agents = init.publicOnly
      ? { http: this.publicHttpAgent, https: this.publicHttpsAgent }
      : { http: this.httpAgent, https: this.httpsAgent };
    const binding = this.checkBinding();
    if (binding instanceof ElysiaStatus) {
      return await Effect.runPromise(Effect.fail(new Error(binding.response.detail)));
    }
    let target = new URL(url);
    const headers = new Headers(init.headers);
    headers.set("accept-encoding", "identity");
    const signal = AbortSignal.any([
      ...(init.signal ? [init.signal] : []),
      AbortSignal.timeout(30_000),
    ]);
    for (let redirects = 0; redirects <= 10; redirects += 1) {
      const requested = target;
      // biome-ignore lint/performance/noAwaitInLoops: The next redirect target is known only after this response.
      const response = await Effect.runPromise(
        Effect.tryPromise({
          catch: (error) => error,
          try: (interrupted) =>
            new Promise<IncomingMessage>((resolve, reject) => {
              const secure = requested.protocol === "https:";
              if (!secure && requested.protocol !== "http:") {
                reject(new Error("Torrent HTTP requests require an HTTP or HTTPS URL"));
                return;
              }
              const cancelled = AbortSignal.any([signal, interrupted]);
              const options = {
                [connectionSignal]: cancelled,
                agent: secure ? agents.https : agents.http,
                headers: Object.fromEntries(headers.entries()),
                method: init.method ?? "GET",
                signal: cancelled,
              };
              const request = (secure ? httpsRequest : httpRequest)(requested, options);
              request.once("response", resolve);
              request.once("error", reject);
              request.end();
            }),
        }),
      );
      const status = response.statusCode ?? 502;
      const { location } = response.headers;
      if ([301, 302, 303, 307, 308].includes(status) && location) {
        response.destroy();
        if (init.redirect === "error") {
          return await Effect.runPromise(
            Effect.fail(new Error("The torrent HTTP request was redirected")),
          );
        }
        const next = new URL(location, target);
        if (next.origin !== target.origin) {
          headers.delete("authorization");
          headers.delete("cookie");
        }
        target = next;
        continue;
      }
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) {
          for (const entry of Array.isArray(value) ? value : [value]) {
            responseHeaders.append(name, entry);
          }
        }
      }
      let stream: Readable = response;
      const decode = responseDecoders[responseHeaders.get("content-encoding") ?? ""];
      if (decode) {
        const decompressed = decode();
        response.once("error", (error) => decompressed.destroy(error));
        decompressed.once("close", () => response.destroy());
        response.pipe(decompressed);
        stream = decompressed;
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
      }
      // Node and DOM declare different reader overloads for the same web stream protocol.
      const body =
        init.method === "HEAD" || [204, 205, 304].includes(status)
          ? null
          : (Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>);
      return new Response(body, {
        headers: responseHeaders,
        status,
        statusText: response.statusMessage,
      });
    }
    return await Effect.runPromise(
      Effect.fail(new Error("The torrent HTTP request redirected too many times")),
    );
  };

  close() {
    this.closed = true;
    for (const controller of this.httpConnections) {
      controller.abort();
    }
    this.httpConnections.clear();
    for (const cancel of this.bridgeOperations) {
      cancel();
    }
    this.bridgeOperations.clear();
    for (const connection of this.bridgeConnections) {
      connection.destroy();
    }
    this.bridgeConnections.clear();
    this.bridgeRelays.clear();
    this.probeResources?.dispose();
    this.probeResources = undefined;
    for (const control of this.probeControls) {
      control.destroy();
    }
    this.probeControls.clear();
    this.httpAgent.destroy();
    this.httpsAgent.destroy();
    this.publicHttpAgent.destroy();
    this.publicHttpsAgent.destroy();
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
  }
}
