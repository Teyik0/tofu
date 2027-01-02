// biome-ignore-all lint/suspicious/noUnnecessaryConditions: Engine results and asynchronous close calls mutate the adapter lifecycle.
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join, posix } from "node:path";

import type {
  Alert,
  Engine,
  FilePolicySnapshot,
  IpFilterRule,
  SdkError,
  TorrentStatus,
} from "@zigtorrent/sdk";
import { alert_mask } from "@zigtorrent/sdk";
import { Cause, Effect, Exit, Result } from "effect";
import { toMagnetURI } from "parse-torrent";

import type { Metainfo } from "./metainfo";
import { encodeMetainfo, hasRepeatedPadding, originalPaths, parseMetainfo } from "./metainfo";
import type { FilePriority } from "./types";

/** Session options resolved by the torrent network service. */
export interface OpenOptions {
  announcePort?: number;
  bindAddress?: string;
  /** IP, CIDR or inclusive IP range strings, already validated by Tofu. */
  blocked?: string[];
  dht?: boolean;
  dhtBootstrapNodes?: string;
  dhtPort?: number;
  enableIncomingTcp?: boolean;
  enableOutgoingTcp?: boolean;
  encryption?: "disabled" | "preferred" | "required";
  listenPort?: number;
  lsd?: boolean;
  maxConnections?: number;
  maxConnectionsPerTorrent?: number;
  natPmp?: boolean;
  natUpnp?: boolean;
  pex?: boolean;
  proxy?: {
    type: "none" | "http" | "socks5";
    host: string;
    port: number;
    username: string;
    password: string;
  };
  stunServer?: string;
  userAgent?: string;
  utp?: boolean;
}

export interface TorrentOptions {
  /** Every wanted file is verified on disk: restart it as a seed without a recheck. */
  complete?: boolean;
  filePaths?: Record<string, string>;
  held?: boolean;
  inTurn?: boolean;
  oldPartsFile?: boolean;
  path: string;
  paused?: boolean;
  placed?: boolean[];
  priorities?: FilePriority[];
  readOnly?: boolean;
  strategy?: "rarest" | "sequential";
  trusted?: boolean;
  /** Hash the existing data once, publish it through `ready`, then honor `paused`. */
  verify?: boolean;
}

export interface FileSnapshot {
  downloaded: number;
  index: number;
  length: number;
  name: string;
  offset: number;
  /** Current local path relative to the save path. */
  path: string;
  priority: number;
  /** Original path in the immutable torrent metadata. */
  torrentPath: string;
}

export interface PeerSnapshot {
  address: string;
  amChoking: boolean;
  amInterested: boolean;
  client: string;
  downloaded: number;
  downloadSpeed: number;
  encrypted: boolean;
  id: string;
  peerChoking: boolean;
  peerInterested: boolean;
  port: number;
  progress: number;
  transport: "tcpIncoming" | "tcpOutgoing" | "utpIncoming" | "utpOutgoing" | "webrtc";
  uploaded: number;
  uploadSpeed: number;
}

export interface TrackerEvent {
  complete?: number;
  incomplete?: number;
  interval?: number;
  message?: string;
  type: "trackerReply" | "trackerError";
  url: string;
}

export interface SessionSnapshot {
  dhtNodes: number;
  downloadSpeed: number;
  listening: boolean;
  localPort: number;
  port: number;
  received: number;
  uploaded: number;
  uploadSpeed: number;
  version: string;
}

const signaling = /^wss?:\/\//iu;
const engineTrackersMax = 16;
const seedModePiecesMax = 65_536;
const lastStatusTimeout = 500;
export const activeTransfersMax = process.platform === "win32" ? 32 : 256;
export const transfersMax = 4096;
export const startedTransfersMax = transfersMax - 256;
const reservedTransfers = activeTransfersMax / 8;
const managedTransfersMax = activeTransfersMax - reservedTransfers;
const checksMax = (reservedTransfers * 3) / 4;
const longChecksMax = Math.max(1, Math.min(4, Math.floor(availableParallelism() / 2)));
const shortCheckBytesMax = 64 * 1024 * 1024;
const forcedMax = managedTransfersMax / 4;
const nativeQueueBelowCapacity = {
  active_downloads: -1,
  active_limit: managedTransfersMax,
  active_seeds: -1,
  dont_count_slow_torrents: false,
  seed_time_limit: -1,
  seed_time_ratio_limit: -1,
  share_ratio_limit: -1,
};
const priorityValues = { high: 7, normal: 4, skip: 0 } as const;
const errnoCodes: Record<string, string> = {
  AccessDenied: "EACCES",
  DiskQuota: "EDQUOT",
  FileNotFound: "ENOENT",
  InputOutput: "EIO",
  NoDevice: "ENODEV",
  NoSpaceLeft: "ENOSPC",
  PermissionDenied: "EPERM",
  ReadOnlyFileSystem: "EROFS",
};
const engineMessages: Record<string, string> = {
  OutOfMemory: "Not enough memory. Pause another torrent and try again.",
};
const encryptionPolicies = {
  disabled: "disabled",
  preferred: "enabled",
  required: "forced",
} as const;
// Storage failures keep their errno names so Tofu classifies them like filesystem errors.
function engineError(error: SdkError | string) {
  const name = typeof error === "string" ? error : error.code;
  const reported = typeof error === "string" ? error : error.message || error.code;
  const message = engineMessages[name] ?? reported;
  const code = errnoCodes[name];
  return Object.assign(
    new Error(code ? `${code}: ${message}` : message, { cause: { code: name } }),
    code ? { code } : {},
  );
}

function endpoint(host: string, port: number) {
  return host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`;
}

function addressValue(address: string) {
  if (isIP(address) === 4) {
    return address.split(".").reduce((value, part) => value * 256n + BigInt(part), 0n);
  }
  const [head = "", tail = ""] = address.split("::");
  const left = head ? head.split(":") : [];
  const right = address.includes("::") && tail ? tail.split(":") : [];
  const groups = address.includes("::")
    ? [...left, ...Array.from({ length: 8 - left.length - right.length }, () => "0"), ...right]
    : address.split(":");
  return groups.reduce((value, group) => value * 65_536n + BigInt(`0x${group || "0"}`), 0n);
}

function valueAddress(value: bigint, family: 4 | 6) {
  const parts = family === 4 ? 4 : 8;
  const size = family === 4 ? 256n : 65_536n;
  const groups: string[] = [];
  let remaining = value;
  for (let index = 0; index < parts; index += 1) {
    groups.unshift(family === 4 ? String(remaining % size) : (remaining % size).toString(16));
    remaining /= size;
  }
  return groups.join(family === 4 ? "." : ":");
}

// shortcut: IPv4-embedded IPv6 rules (::ffff:a.b.c.d) are not expanded; parse them if a list needs it.
function filterRule(rule: string): IpFilterRule {
  const [first = "", last] = rule.split("-");
  const [address = "", bits] = first.split("/");
  const family = isIP(address) === 6 ? 6 : 4;
  if (last !== undefined) {
    return { first: address, flags: 1, last };
  }
  if (bits === undefined) {
    return { first: address, flags: 1, last: address };
  }
  const host = BigInt((family === 4 ? 32 : 128) - Number(bits));
  const span = 2n ** host;
  const start = (addressValue(address) / span) * span;
  return {
    first: valueAddress(start, family),
    flags: 1,
    last: valueAddress(start + span - 1n, family),
  };
}

/** Owns the torrent session of one network configuration on the process-wide engine. */
export class NativeClient extends EventEmitter {
  readonly torrents = new Map<string, NativeTorrent>();
  readonly handles = new Map<number, NativeTorrent>();
  readonly engine: Engine;
  snapshot: SessionSnapshot = {
    dhtNodes: 0,
    downloadSpeed: 0,
    listening: false,
    localPort: 0,
    port: 0,
    received: 0,
    uploaded: 0,
    uploadSpeed: 0,
    version: "zigtorrent",
  };
  destroyed = false;
  readonly maxConnectionsPerTorrent: number;
  /** Outgoing peer transport for downloads; seeds accept whatever the shared listener carries. */
  readonly transport: "auto" | "tcp" | "utp";
  /** WebRTC peers need a direct route: proxies and bound interfaces disable them. */
  readonly rtc: boolean;
  /** A required proxy fails closed: no local listener, and only SOCKS5 can relay peers to seeds. */
  readonly proxied: boolean;
  /** SOCKS5 relays incoming uTP, so complete torrents can still seed behind it. */
  readonly socks: boolean;
  private readonly stunServer: string | undefined;
  private rtcTrackers: string[] = [];
  private readonly filter: IpFilterRule[];
  private readonly limits = { download_limit_bytes_s: -1, upload_limit_bytes_s: -1 };
  private readonly removals = new Map<string, Promise<Error | null>>();
  private readonly checks = new Set<NativeTorrent>();
  private readonly waitingChecks = new Set<NativeTorrent>();
  private readonly forced = new Set<NativeTorrent>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly opened: Promise<void>;
  private readonly services = { dht: false, listening: false };
  private ticking = false;
  private ticks = 0;
  private closing: Promise<void> | undefined;

  constructor(engine: Engine, options: OpenOptions) {
    super();
    this.engine = engine;
    this.maxConnectionsPerTorrent = options.maxConnectionsPerTorrent ?? 40;
    this.proxied = Boolean(options.proxy && options.proxy.type !== "none");
    this.socks = options.proxy?.type === "socks5";
    this.rtc = !(options.bindAddress || this.proxied);
    this.stunServer = options.stunServer || undefined;
    if (options.utp === false) {
      this.transport = "tcp";
    } else if (options.enableOutgoingTcp === false) {
      this.transport = "utp";
    } else {
      this.transport = "auto";
    }
    this.filter = (options.blocked ?? []).map(filterRule);
    this.opened = this.open(options);
    Effect.runCallback(Effect.tryPromise({ catch: (cause) => cause, try: () => this.opened }), {
      onExit: (exit) => {
        if (Exit.isFailure(exit) && !this.destroyed) {
          this.emit("error", Cause.squash(exit.cause));
        }
      },
    });
    this.timer = setInterval(() => {
      if (this.ticking || this.destroyed || !this.snapshot.listening) {
        return;
      }
      this.ticking = true;
      Effect.runCallback(Effect.tryPromise({ catch: (cause) => cause, try: () => this.tick() }), {
        onExit: (exit) => {
          this.ticking = false;
          if (Exit.isFailure(exit) && !this.destroyed) {
            this.emit("error", Cause.squash(exit.cause));
          }
        },
      });
    }, 250);
    this.timer.unref();
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Session settings, listener and optional discovery services start in one ordered sequence.
  private async open(options: OpenOptions) {
    const proxy = options.proxy?.type === "none" ? undefined : options.proxy;
    const socks = proxy?.type === "socks5";
    const settings = await this.engine.apply_settings({
      ...nativeQueueBelowCapacity,
      // The default mask reports errors only; Tofu consumes lifecycle, storage and tracker events.
      alert_mask: alert_mask([
        "error",
        "status",
        "storage",
        "tracker",
        "file_progress",
        "piece_progress",
        "ip_block",
        "performance_warning",
      ]),
      connections_limit: options.maxConnections ?? 200,
      enable_dht: options.dht !== false,
      enable_incoming_tcp: options.enableIncomingTcp !== false,
      // An HTTP proxy accepts no peers; SOCKS5 relays incoming uTP to seeds through its association.
      enable_incoming_utp: options.utp !== false && (!proxy || socks),
      // Enabling LSD starts it on the automatic interfaces; a required proxy never exposes it.
      enable_lsd: options.lsd !== false && !proxy,
      enable_natpmp: options.natPmp === true,
      enable_outgoing_tcp: options.enableOutgoingTcp !== false,
      enable_outgoing_utp: options.utp !== false,
      enable_upnp: options.natUpnp === true,
      in_enc_policy: encryptionPolicies[options.encryption ?? "preferred"],
      out_enc_policy: encryptionPolicies[options.encryption ?? "preferred"],
      proxy_type: proxy?.type ?? "none",
      ...(proxy
        ? {
            proxy_hostname: proxy.host,
            proxy_hostnames: true,
            proxy_password: proxy.password,
            proxy_peer_connections: true,
            proxy_port: proxy.port,
            proxy_tracker_connections: true,
            proxy_username: proxy.username,
            zt_proxy_dht: socks,
            zt_proxy_require: true,
            zt_proxy_udp_associate: socks,
            zt_proxy_webseeds: true,
          }
        : {}),
      ...(options.userAgent ? { user_agent: options.userAgent } : {}),
      zt_enable_pcp: options.natPmp === true,
    });
    if (settings.error) {
      throw engineError(settings.error);
    }
    const filtered = await this.engine.set_ip_filter(this.filter);
    if (filtered.error) {
      throw engineError(filtered.error);
    }
    const host = options.bindAddress ?? "0.0.0.0";
    // A required proxy fails closed: the engine refuses local listeners, LSD and seeding.
    let port = 0;
    if (!proxy) {
      const listening = await this.engine.listen_tcp({
        listen_address: endpoint(host, options.listenPort ?? 0),
      });
      if (listening.error) {
        throw engineError(listening.error);
      }
      this.services.listening = true;
      port = Number(listening.data.bound_address?.split(":").pop() ?? 0);
    }
    if (options.dht !== false && (!proxy || socks)) {
      // Port 0 shares the listener's UDP socket with uTP, so port mapping covers both.
      const dht = await this.engine.dht_start({
        listen_address: endpoint(host, options.dhtPort ?? 0),
        ...(options.dhtBootstrapNodes ? { bootstrap: options.dhtBootstrapNodes } : {}),
      });
      this.services.dht = dht.error === null;
      // Behind a proxy the DHT exists only through its UDP association, so losing it fails closed.
      if (dht.error && proxy) {
        throw engineError(dht.error);
      }
      if (dht.error) {
        this.emit("warning", engineError(dht.error));
      }
      // The listener starts before the proxy answers; a refused association fails the session.
      const deadline = Date.now() + 10_000;
      let association = dht.data;
      while (socks && association?.proxy_association !== "up" && !this.destroyed) {
        if (association?.proxy_association === "retrying" || Date.now() > deadline) {
          throw new Error("The SOCKS5 proxy refused the DHT UDP association");
        }
        // biome-ignore lint/performance/noAwaitInLoops: Each poll depends on the previous association state.
        await Bun.sleep(50);
        const polled = await this.engine.dht_snapshot();
        if (polled.error) {
          throw engineError(polled.error);
        }
        association = polled.data;
      }
    }
    const limited = await this.engine.set_rate_limits(this.limits);
    if (limited.error) {
      throw engineError(limited.error);
    }
    if (this.destroyed) {
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      listening: true,
      localPort: port,
      port: options.announcePort ?? port,
    };
    this.emit("listening");
    this.emit("snapshot", this.snapshot);
  }

  /** WebSocket trackers are session-wide signaling servers that apply to torrents started afterwards. */
  async registerRtc(urls: string[]) {
    const added = urls.filter((url) => !this.rtcTrackers.includes(url));
    // shortcut: the engine accepts four signaling trackers per session; later ones are ignored.
    const trackers = [...this.rtcTrackers, ...added].slice(0, 4);
    if (!this.rtc || trackers.length === this.rtcTrackers.length) {
      return;
    }
    const registered = await this.engine.set_rtc_trackers({
      trackers,
      ...(this.stunServer ? { stun_server: this.stunServer } : {}),
    });
    if (registered.error) {
      this.emit("warning", engineError(registered.error));
      return;
    }
    this.rtcTrackers = trackers;
  }

  /** Runs a native control command in the background and reports its failure. */
  command(operation: string, pending: Promise<{ error: SdkError | null }>) {
    Effect.runCallback(Effect.tryPromise({ catch: (cause) => cause, try: () => pending }), {
      onExit: (exit) => {
        if (this.destroyed) {
          return;
        }
        if (Exit.isFailure(exit)) {
          this.emit("warning", Cause.squash(exit.cause));
        } else if (exit.value.error) {
          const { message, code } = exit.value.error;
          this.emit(
            "warning",
            new Error(`The torrent engine rejected ${operation}: ${message || code}`),
          );
        }
      },
    });
  }

  private async tick() {
    // The engine ticks on its own; one state_update alert per changed torrent selects the refreshes.
    const posted = await this.engine.post_torrent_updates();
    if (posted.error?.code === "EngineClosed") {
      throw engineError(posted.error);
    }
    const batch = await this.engine.pop_alerts();
    if (batch.error) {
      if (batch.error.code === "EngineClosed") {
        throw engineError(batch.error);
      }
      return;
    }
    // Torrents that changed on Tofu's side (start, admission) are refreshed without waiting for an alert,
    // and unfinished transfers once per second in case a completion update was coalesced away.
    const sweep = this.ticks % 4 === 0;
    const changed = new Set(
      [...this.handles.values()].filter(
        (torrent) => torrent.due || (sweep && !torrent.paused && !torrent.done),
      ),
    );
    for (const alert of batch.data.alerts) {
      const torrent = this.handles.get(alert.handle);
      if (torrent) {
        changed.add(torrent);
        torrent.receive(alert);
      } else if (
        alert.error &&
        ["listen_failed", "portmap_error", "socks5", "udp_error"].includes(alert.type)
      ) {
        this.emit("warning", engineError(alert.error));
      }
    }
    // Issue the commands together: the SDK pipelines them through its native command slots.
    await Promise.all([...changed].map((torrent) => torrent.refresh()));
    this.ticks += 1;
    if (this.ticks % 4 === 0) {
      const stats = await this.engine.session_stats();
      if (stats.error === null) {
        this.snapshot.dhtNodes = Number(stats.data["dht.dht_nodes"]);
        this.snapshot.received = Number(stats.data["net.recv_payload_bytes"]);
        this.snapshot.uploaded = Number(stats.data["net.sent_payload_bytes"]);
      }
    }
    const torrents = [...this.torrents.values()];
    this.snapshot.downloadSpeed = torrents.reduce((sum, torrent) => sum + torrent.downloadSpeed, 0);
    this.snapshot.uploadSpeed = torrents.reduce((sum, torrent) => sum + torrent.uploadSpeed, 0);
    this.emit("snapshot", this.snapshot);
  }

  async add(parsed: Metainfo, options: TorrentOptions) {
    if (this.torrents.has(parsed.infoHash)) {
      throw new Error("The torrent is already active");
    }
    const torrent = new NativeTorrent(this, parsed, options);
    this.torrents.set(parsed.infoHash, torrent);
    const releaseError = await this.removals.get(parsed.infoHash);
    if (releaseError) {
      this.torrents.delete(parsed.infoHash);
      throw releaseError;
    }
    if (options.complete && !options.verify) {
      if (!this.canCheck(torrent)) {
        this.waitingChecks.add(torrent);
        return torrent;
      }
      this.checks.add(torrent);
    }
    const failure = await torrent.start();
    if (failure) {
      this.torrents.delete(parsed.infoHash);
      this.endCheck(torrent);
      throw failure;
    }
    return torrent;
  }

  endCheck(torrent: NativeTorrent) {
    this.waitingChecks.delete(torrent);
    this.checks.delete(torrent);
    this.startChecks();
  }

  private startChecks() {
    if (this.destroyed) {
      return;
    }
    for (const inTurn of [false, true]) {
      for (const next of this.waitingChecks) {
        if (this.checks.size >= checksMax) {
          return;
        }
        if (Boolean(next.options.inTurn) === inTurn && this.canCheck(next)) {
          this.waitingChecks.delete(next);
          this.checks.add(next);
          next.startLater();
        }
      }
    }
  }

  private canCheck({ longCheck }: NativeTorrent) {
    const longChecks = [...this.checks].filter((torrent) => torrent.longCheck).length;
    return this.checks.size < checksMax && !(longCheck && longChecks >= longChecksMax);
  }

  awaitsCheck(torrent: NativeTorrent) {
    return this.waitingChecks.has(torrent);
  }

  checkFirst(torrent: NativeTorrent) {
    if (this.waitingChecks.has(torrent)) {
      torrent.options.inTurn = false;
      this.startChecks();
    }
  }

  force(torrent: NativeTorrent, forced: boolean) {
    const accepted = forced && (this.forced.has(torrent) || this.forced.size < forcedMax);
    const changed = accepted ? !this.forced.has(torrent) : this.forced.has(torrent);
    if (changed) {
      if (accepted) {
        this.forced.add(torrent);
      } else {
        this.forced.delete(torrent);
      }
      this.command(
        "active torrents",
        this.engine.apply_settings({ active_limit: managedTransfersMax - this.forced.size }),
      );
    }
    return accepted;
  }

  remove(
    id: string,
    _options: { destroyStore: boolean },
    callback: (error?: Error | null) => void,
  ) {
    const torrent = this.torrents.get(id);
    if (!torrent) {
      queueMicrotask(() => callback());
      return;
    }
    if (this.removals.has(id)) {
      throw new Error("The torrent is already being removed");
    }
    this.torrents.delete(id);
    torrent.destroyed = true;
    this.endCheck(torrent);
    this.force(torrent, false);
    const { handle } = torrent;
    const removal = (async () => {
      if (handle === null) {
        return null;
      }
      this.handles.delete(handle);
      const removed = await this.release(handle, torrent);
      return removed.error && removed.error.code !== "InvalidTransferHandle"
        ? engineError(removed.error)
        : null;
    })();
    this.removals.set(id, removal);
    Effect.runCallback(Effect.tryPromise({ catch: (cause) => cause, try: () => removal }), {
      onExit: (exit) => {
        this.removals.delete(id);
        const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit.value;
        if (failure instanceof Error) {
          callback(failure);
        } else {
          callback(failure ? new Error(String(failure)) : null);
        }
      },
    });
    torrent.emit("close");
  }

  private async release(handle: number, torrent: NativeTorrent) {
    await torrent.countLast(handle);
    return await this.engine.remove(handle);
  }

  setRateLimits(limits: { downloadLimit?: number; uploadLimit?: number }) {
    // Tofu stores zero or negative limits as unlimited; the engine uses -1 and blocks at 0.
    if (limits.downloadLimit !== undefined) {
      this.limits.download_limit_bytes_s = limits.downloadLimit > 0 ? limits.downloadLimit : -1;
    }
    if (limits.uploadLimit !== undefined) {
      this.limits.upload_limit_bytes_s = limits.uploadLimit > 0 ? limits.uploadLimit : -1;
    }
    this.command("rate limits", this.engine.set_rate_limits({ ...this.limits }));
  }

  banPeer(address: string) {
    this.filter.push({ first: address, flags: 1, last: address });
    // The engine replaces its whole rule list and disconnects matching live peers.
    this.command("ban", this.engine.set_ip_filter([...this.filter]));
  }

  async diagnostics() {
    const [stats, peers] = await Promise.all([
      this.engine.session_stats(),
      Promise.all([...this.handles.keys()].map((handle) => this.engine.peer_info(handle))),
    ]);
    const connected = peers.flatMap((result) => result.data ?? []);
    const incoming = connected.filter((peer) => peer.incoming).length;
    const pending = connected.filter((peer) => peer.flags.includes("connecting")).length;
    return {
      connectedIncoming: incoming,
      connectedOutgoing: connected.length - incoming - pending,
      connectedTotal: connected.length - pending,
      engine: "zigtorrent",
      metrics: Object.fromEntries(
        Object.entries(stats.data ?? {}).map(([name, value]) => [name, Number(value)]),
      ),
      pendingOutgoing: pending,
      recentErrors: [] as string[],
    };
  }

  destroy(callback: (error?: Error | null) => void) {
    if (!this.closing) {
      this.destroyed = true;
      clearInterval(this.timer);
      this.closing = (async () => {
        // Opening failures were already reported; teardown only releases what was acquired, and a
        // stuck open must not hold the process shutdown.
        await Effect.runPromise(
          Effect.result(Effect.tryPromise(() => this.opened).pipe(Effect.timeout(5000))),
        );
        const handles = [...this.handles];
        for (const torrent of this.torrents.values()) {
          torrent.destroyed = true;
          torrent.emit("close");
        }
        this.torrents.clear();
        this.handles.clear();
        await Promise.all([
          ...handles.map(([handle, torrent]) => this.release(handle, torrent)),
          ...this.removals.values(),
        ]);
        if (this.services.dht) {
          await this.engine.dht_stop();
        }
        if (this.services.listening) {
          const stopped = await this.engine.listen_tcp_stop();
          if (stopped.error) {
            throw engineError(stopped.error);
          }
        }
      })();
    }
    Effect.runCallback(
      Effect.tryPromise(() => this.closing as Promise<void>).pipe(
        Effect.match({
          onFailure: (error) => callback(error instanceof Error ? error : new Error(String(error))),
          onSuccess: () => callback(),
        }),
      ),
    );
  }
}

/** Converts engine statuses and alerts into the lifecycle consumed by Tofu services. */
export class NativeTorrent extends EventEmitter {
  readonly client: NativeClient;
  readonly infoHash: string;
  readonly longCheck: boolean;
  readonly options: TorrentOptions;
  handle: number | null = null;
  ready = false;
  destroyed = false;
  paused: boolean;
  /** One check of the existing data is published through `ready` before the torrent goes on. */
  verifying = false;
  held: boolean;
  /** The next client tick refreshes this torrent even when the engine posts no update. */
  due = true;
  metadata = false;
  missingPieceLayers: boolean;
  repeatedPadding = false;
  torrentFile = Buffer.alloc(0);
  name = "";
  length = 0;
  downloaded = 0;
  uploaded = 0;
  received = 0;
  downloadSpeed = 0;
  uploadSpeed = 0;
  progress = 0;
  numPeers = 0;
  done = false;
  private = false;
  comment = "";
  createdBy = "";
  pieceLength = 0;
  pieces: (null | false)[] = [];
  files: FileSnapshot[] = [];
  peers: PeerSnapshot[] = [];
  private readonly magnet: string;
  private readonly signaling: string[];
  private readonly sourcePeers: string[];
  private readonly manualPeers = new Set<string>();
  private readonly trackerStates = new Map<string, string>();
  private priorities: number[] | undefined;
  private admitted = false;
  private refusedReservation = false;
  private limits: { download_limit_bytes_s: number; upload_limit_bytes_s: number } | null = null;
  private masked = false;
  private firstLast = false;
  private metadataEmitted = false;
  private placeholder = false;
  private readonly recorded: boolean;
  private seeding = false;
  private parked = false;
  rechecking = false;
  private forced = false;
  private lastError: string | null = null;
  private counted = { handle: -1, received: 0, uploaded: 0 };
  private verifiedPieces = -1;
  private fileProgressPieces = -1;
  private trackersDue = true;
  private pendingSelections = 0;
  placing = false;
  private reopened = false;
  accepted = new Set<number>();
  placed: boolean[] | undefined;
  moved = false;

  constructor(client: NativeClient, parsed: Metainfo, options: TorrentOptions) {
    super();
    this.client = client;
    this.infoHash = parsed.infoHash;
    this.options = options;
    this.paused = options.paused ?? false;
    this.held = options.held === true;
    // WebSocket trackers are signaling servers, registered with the session instead.
    this.magnet = toMagnetURI({
      ...parsed,
      announce: parsed.announce.filter((url) => !signaling.test(url)),
      ...(this.held ? { peerAddresses: [] } : {}),
      ...(this.held && parsed.hybrid ? { urlList: [] } : {}),
    });
    this.signaling = parsed.announce.filter((url) => signaling.test(url));
    this.sourcePeers = parsed.peerAddresses ?? [];
    this.recorded = options.trusted === true && (parsed.pieces?.length ?? 0) <= seedModePiecesMax;
    this.longCheck = !this.recorded && (parsed.length ?? 0) > shortCheckBytesMax;
    this.priorities = options.priorities?.map((priority) => priorityValues[priority]);
    this.placed = options.placed;
    this.missingPieceLayers = parsed.hybrid?.pieceLayers === null;
    if (parsed.infoBuffer && !this.missingPieceLayers) {
      this.metadata = true;
      this.torrentFile = encodeMetainfo(parsed);
    }
  }

  get waiting() {
    return !this.paused && (this.parked || this.client.awaitsCheck(this));
  }

  startLater() {
    this.background(async () => {
      const failure = await this.start();
      if (failure) {
        throw failure;
      }
    });
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: The start call depends on metadata, completion and local file remapping.
  async start() {
    const { engine } = this.client;
    const parsed = this.metadata ? await parseMetainfo(this.torrentFile) : null;
    const files = parsed?.files ?? [];
    // Multi-file content always shares one root folder, which a local rename may replace.
    const local = files.map((file) => {
      const original = file.path.split("\\").join("/");
      return this.options.filePaths?.[original] ?? original;
    });
    const name = parsed?.name ?? this.infoHash;
    // A multi-file torrent may hold a single file; only the metadata layout tells them apart.
    const folder = Boolean(parsed?.info && "files" in parsed.info);
    const root = parsed ? ((local[0] ?? name).split("/")[0] ?? name) : null;
    const inside = parsed?.hybrid && !folder ? "" : (root ?? "");
    const contained = folder || parsed?.hybrid !== undefined;
    const output = root
      ? join(this.options.path, contained ? inside : (local[0] ?? root))
      : join(tmpdir(), `tofu-metadata-${this.infoHash}`);
    const names = parsed?.info ? originalPaths(parsed) : [];
    const mappings = contained
      ? local.flatMap((path, index) =>
          path === files[index]?.path.split("\\").join("/") && !names[index]?.includes("\uFEFF")
            ? []
            : [{ file_index: index, path: posix.relative(inside, path) }],
        )
      : [];
    const ownMappings =
      folder && mappings.length === 0 && !this.options.oldPartsFile
        ? [{ file_index: 0, path: names[0] ?? "" }]
        : mappings;
    // parse-torrent always writes an announce-list, which the engine rejects when it is empty.
    const text = (value: string | Buffer) =>
      Buffer.concat([Buffer.from(`${Buffer.byteLength(value)}:`), Buffer.from(value)]);
    const trackers = (parsed?.announce ?? [])
      .filter((url) => !signaling.test(url))
      .slice(0, engineTrackersMax);
    await this.client.registerRtc(this.signaling);
    if (this.destroyed) {
      return null;
    }
    const torrent = parsed?.infoBuffer
      ? new Uint8Array(
          Buffer.concat([
            Buffer.from("d"),
            ...(trackers[0]
              ? [
                  text("announce"),
                  text(trackers[0]),
                  text("announce-list"),
                  Buffer.from("l"),
                  ...trackers.flatMap((url) => [Buffer.from("l"), text(url), Buffer.from("e")]),
                  Buffer.from("e"),
                ]
              : []),
            text("info"),
            Buffer.from(parsed.infoBuffer),
            ...(parsed.hybrid?.pieceLayers
              ? [text("piece layers"), parsed.hybrid.pieceLayers]
              : []),
            Buffer.from("e"),
          ]),
        )
      : undefined;
    this.placeholder = torrent === undefined;
    this.verifying = Boolean(torrent && this.options.verify);
    // Shared (hard-linked) data is never opened for writing: the engine verifies it as a seed.
    this.seeding = Boolean(
      torrent &&
      (!this.client.proxied || this.client.socks) &&
      (this.options.readOnly || (this.options.complete && !this.verifying)),
    );
    // shortcut: read-only shared data restarts as a seed, so an incomplete shared torrent fails verification; add an upload-only download path if that case appears.
    const trusted = !this.verifying && this.recorded;
    const started = this.seeding
      ? await engine.start_seed({
          // A full check reads every piece without writing, which keeps shared hard links intact.
          ...(this.verifying ? { check_mode: "full" as const } : {}),
          ...(trusted ? { seed_mode: true } : {}),
          // Seeds default to TCP; a uTP-only session serves them over uTP.
          ...(this.client.transport === "utp" ? { transport: "utp" as const } : {}),
          ...(mappings.length ? { file_paths: mappings } : {}),
          source_path: output,
          torrent: torrent as Uint8Array,
        })
      : await engine.start({
          defer_storage: true,
          dynamic_selection: true,
          keep_discovering: true,
          magnet: this.magnet,
          output_path: output,
          // Behind a proxy only a SOCKS5 association accepts peers, and it relays uTP.
          ...(this.client.proxied && !(this.client.socks && this.client.transport !== "tcp")
            ? {}
            : { seed_after_download: {} }),
          sequential_download: this.options.strategy === "sequential",
          // SOCKS5 carries uTP through its UDP association and falls back to TCP through the proxy.
          transport: this.client.transport,
          swarm: { peers_max: Math.min(64, this.client.maxConnectionsPerTorrent) },
          // The engine's default overall budget is 30 seconds.
          timeout_ms: 4_294_967_295,
          // Existing bytes are revalidated at admission instead of rejecting the output path.
          ...(torrent ? { resume_existing: true, torrent } : {}),
          ...(ownMappings.length ? { file_paths: ownMappings } : {}),
          ...(torrent && (this.priorities?.length === files.length || this.verifying)
            ? {
                // Verification never creates files: missing ones are skipped until a resume.
                file_priorities: files.map((_, index) => {
                  const priority = this.priorities?.[index] ?? 4;
                  const missing =
                    (this.verifying || priority === 0) &&
                    !existsSync(
                      contained ? join(output, posix.relative(inside, local[index] ?? "")) : output,
                    );
                  this.masked ||= this.verifying && missing;
                  if (missing) {
                    return 0;
                  }
                  const placed = this.placed?.[index] ?? priority > 0;
                  this.placing ||= placed !== priority > 0;
                  return placed ? priority || 4 : 0;
                }),
              }
            : {}),
        });
    if (started.error) {
      return engineError(started.error);
    }
    const handle = started.data;
    if (this.destroyed) {
      this.client.command("remove", engine.remove(handle));
      return null;
    }
    if (this.held) {
      const halted = await engine.set_upload_mode(handle, true);
      if (halted.error) {
        this.client.command("remove", engine.remove(handle));
        return engineError(halted.error);
      }
    }
    this.handle = handle;
    this.client.handles.set(handle, this);
    if (this.placing) {
      this.client.command("upload mode", engine.set_upload_mode(handle, true));
    }
    if (this.limits) {
      this.client.command("torrent rate limits", engine.set_rate_limits(this.limits, handle));
    }
    if (this.paused) {
      this.pause();
    } else {
      if (!this.seeding) {
        this.client.command("queue", engine.set_auto_managed(handle, true));
      }
      if (!(this.held || this.placing)) {
        this.connectPeers(handle, this.manualPeers);
      }
    }
    if (torrent) {
      await this.loadMetadata(handle);
    }
    // Seeds own verified storage already; they still publish metadata to Tofu's admission checks.
    this.admitted = this.seeding;
    return null;
  }

  private async loadMetadata(handle: number) {
    const { engine } = this.client;
    const [metadata, exported] = await Promise.all([
      engine.metadata(handle),
      this.metadata ? null : engine.export_torrent(handle),
    ]);
    if (metadata.error || exported?.error) {
      return;
    }
    if (exported) {
      this.torrentFile = Buffer.from(exported.data);
      this.metadata = true;
      this.missingPieceLayers = false;
    }
    const parsed = await parseMetainfo(this.torrentFile);
    this.repeatedPadding = !this.seeding && hasRepeatedPadding(parsed);
    this.name = metadata.data.name;
    this.length = Number(metadata.data.length_bytes);
    this.pieceLength = Number(metadata.data.piece_length_bytes);
    this.private = parsed.private === true;
    this.comment = parsed.comment ?? "";
    this.createdBy = parsed.createdBy ?? "";
    this.files = (parsed.files ?? []).map((file, index) => {
      const torrentPath = file.path.split("\\").join("/");
      const path = this.options.filePaths?.[torrentPath] ?? torrentPath;
      return {
        downloaded: this.files[index]?.downloaded ?? 0,
        index,
        length: file.length,
        name: basename(path),
        offset: file.offset,
        path,
        priority: this.priorities?.[index] ?? 4,
        torrentPath,
      };
    });
    if (this.pieces.length !== metadata.data.piece_count) {
      this.pieces = Array.from({ length: metadata.data.piece_count }, () => false);
    }
  }

  // Metadata becomes visible, Tofu validates its paths, then storage is admitted at the final path.
  private async admit() {
    this.metadataEmitted = true;
    this.emit("metadata");
    if (this.destroyed || this.handle === null) {
      return;
    }
    const { engine } = this.client;
    if (this.placeholder) {
      // The output path is fixed at start, so a magnet restarts with its metadata once it is known.
      const previous = this.handle;
      this.client.handles.delete(previous);
      this.handle = null;
      const removed = await engine.remove(previous);
      if (removed.error) {
        this.fail(engineError(removed.error));
        return;
      }
      const failure = await this.start();
      if (failure) {
        this.fail(failure);
        return;
      }
    }
    if (this.destroyed || this.handle === null || this.seeding) {
      return;
    }
    const admitted = await engine.admit_storage(this.handle);
    if (admitted.error) {
      this.fail(engineError(admitted.error));
      return;
    }
    this.admitted = true;
    if (this.verifying || this.held || this.placing) {
      return;
    }
    // Admission restarts the transfer, which drops the contacts from the magnet link.
    this.connectPeers(this.handle);
  }

  release() {
    this.held = false;
    if (this.handle !== null && !this.placing) {
      this.client.command("upload mode", this.openTransfer(this.handle));
    }
  }

  private async openTransfer(handle: number) {
    const opened = await this.client.engine.set_upload_mode(handle, false);
    if (opened.error === null && this.current(handle)) {
      this.connectPeers(handle);
    }
    return opened;
  }

  private connectPeers(
    handle: number,
    peers: Iterable<string> = [...this.sourcePeers, ...this.manualPeers],
  ) {
    for (const address of peers) {
      this.client.command("connect peer", this.client.engine.connect_peer(handle, address));
    }
  }

  receive(alert: Alert) {
    if (this.destroyed) {
      return;
    }
    // Metadata and lifecycle alerts only mark the torrent for refresh; statuses carry the state.
    if (alert.type.startsWith("tracker_") || alert.type === "scrape_reply") {
      this.trackersDue = true;
    } else if (
      ["file_error", "metadata_failed"].includes(alert.type) &&
      alert.error !== "HardLinkUnsupported"
    ) {
      this.fail(engineError(alert.error ?? alert.type));
    }
    // torrent_error also reports recoverable tracker and proxy failures; the status error decides.
  }

  private background(task: () => Promise<void>) {
    Effect.runCallback(Effect.tryPromise({ catch: (cause) => cause, try: task }), {
      onExit: (exit) => {
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause);
          this.fail(failure instanceof Error ? failure : new Error(String(failure)));
        }
      },
    });
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Publish one coherent engine status before emitting lifecycle events.
  async refresh() {
    const { handle } = this;
    if (handle === null || this.destroyed) {
      return;
    }
    const { engine } = this.client;
    const { placing, reopened } = this;
    this.due = false;
    const status = await engine.torrent_status(handle);
    if (status.error || this.handle !== handle || this.destroyed) {
      return;
    }
    const current = status.data;
    this.parked = current.paused && !this.paused;
    const piecesChanged = current.pieces_verified !== this.verifiedPieces;
    const filesChanged = current.pieces_verified !== this.fileProgressPieces;
    const [availability, progress, peers, trackers] = await Promise.all([
      this.admitted && piecesChanged ? engine.availability(handle) : null,
      this.admitted && filesChanged && this.files.length ? engine.file_progress(handle) : null,
      current.num_peers > 0 || this.peers.length ? engine.peer_info(handle) : null,
      this.trackersDue ? engine.trackers(handle) : null,
    ]);
    if (this.handle !== handle || this.destroyed) {
      return;
    }
    if (!this.metadataEmitted && current.has_metadata) {
      this.metadataEmitted = true;
      this.background(async () => {
        if (this.placeholder) {
          await this.loadMetadata(handle);
        }
        await this.admit();
        this.due = true;
      });
      return;
    }
    const deltas = this.count(handle, current);
    this.progress = current.progress;
    this.numPeers = current.num_peers;
    this.uploadSpeed = current.upload_rate_bytes_s;
    this.downloadSpeed = current.is_finished ? 0 : current.download_rate_bytes_s;
    let newlyVerified = false;
    if (availability && availability.error === null) {
      const bits = availability.data.piece_bits;
      const pieces = Array.from({ length: availability.data.piece_count }, (_, index) =>
        // biome-ignore lint/suspicious/noBitwiseOperators: The engine supplies an MSB-first packed bitfield.
        (bits[Math.floor(index / 8)] ?? 0) & (128 >> (index % 8)) ? null : false,
      );
      newlyVerified = pieces.some((piece, index) => piece === null && this.pieces[index] !== null);
      this.pieces = pieces;
      this.verifiedPieces = current.pieces_verified;
    }
    const completed: number[] = [];
    if (progress && progress.error === null) {
      for (const [index, bytes] of progress.data.entries()) {
        const file = this.files[index];
        if (file) {
          const downloaded = Number(bytes);
          if (downloaded === file.length && file.downloaded !== downloaded) {
            completed.push(index);
          }
          file.downloaded = downloaded;
        }
      }
      this.downloaded = Number(progress.data.reduce((sum, bytes) => sum + bytes, 0n));
      this.fileProgressPieces = current.pieces_verified;
    }
    if (current.error && this.lastError !== current.error) {
      this.lastError = current.error;
      // The status error also carries recoverable tracker and proxy failures; only a failed transfer stops.
      const transfer = await engine.snapshot(handle);
      if (transfer.data?.state === "failed") {
        this.fail(engineError(transfer.data.error ?? current.error));
        return;
      }
    }
    if (peers && peers.error === null) {
      this.peers = peers.data.map((peer) => ({
        address: peer.endpoint?.address ?? "",
        amChoking: peer.flags.includes("choked"),
        amInterested: peer.flags.includes("interesting"),
        client: peer.client,
        downloaded: Number(peer.downloaded_bytes),
        downloadSpeed: peer.download_rate_bytes_s,
        encrypted: peer.encrypted,
        id: peer.peer_id,
        peerChoking: peer.flags.includes("remote_choked"),
        peerInterested: peer.flags.includes("remote_interested"),
        port: peer.endpoint?.port ?? 0,
        progress: peer.progress,
        transport:
          peer.connection_type === "rtc"
            ? "webrtc"
            : `${peer.utp ? "utp" : "tcp"}${peer.incoming ? "Incoming" : "Outgoing"}`,
        uploaded: Number(peer.uploaded_bytes),
        uploadSpeed: peer.upload_rate_bytes_s,
      }));
    }
    if (trackers && trackers.error === null) {
      this.trackersDue = false;
      for (const entry of trackers.data) {
        const signature = `${entry.announces}:${entry.fails}:${entry.message ?? ""}:${entry.last_error ?? ""}`;
        if (this.trackerStates.get(entry.url) === signature) {
          continue;
        }
        this.trackerStates.set(entry.url, signature);
        if (entry.last_error || entry.message_kind === "failure") {
          this.emit("tracker", {
            message: entry.message ?? entry.last_error ?? "The tracker request failed",
            type: "trackerError",
            url: entry.url,
          } satisfies TrackerEvent);
        } else if (entry.announces > 0) {
          this.emit("tracker", {
            complete: entry.seeders,
            incomplete: entry.leechers,
            interval: entry.interval_s,
            type: "trackerReply",
            url: entry.url,
          } satisfies TrackerEvent);
        }
      }
    }
    const checkInterruptedByQueue =
      this.seeding &&
      !this.paused &&
      current.paused &&
      current.pieces_verified < current.num_pieces;
    if (
      this.admitted &&
      !this.ready &&
      !checkInterruptedByQueue &&
      ["downloading", "finished", "seeding"].includes(current.state)
    ) {
      this.ready = true;
      this.verifying = false;
      this.client.endCheck(this);
      if (!this.paused) {
        if (this.seeding || this.forced) {
          this.queue(handle);
        }
        if (!(this.held || this.placing)) {
          this.connectPeers(handle);
        }
      }
      this.emit("ready");
    }
    this.reportTraffic(deltas);
    if (newlyVerified) {
      this.emit("verified");
    }
    if (completed.length) {
      this.emit("completed", completed);
    }
    // The engine reports a finished selection only after its physical flush.
    this.rechecking = this.ready && current.state === "checking_files";
    const finished =
      this.ready && current.is_finished && !(this.masked || this.rechecking || placing || reopened);
    if (finished && !this.done) {
      this.done = true;
      this.emit("done");
    } else if (!finished) {
      this.done = false;
    }
  }

  private count(handle: number, current: TorrentStatus) {
    const received = Number(current.total_download_bytes);
    const uploaded = Number(current.total_upload_bytes);
    // Counters restart with each engine handle; deltas never count a previous handle twice.
    const deltas =
      this.counted.handle === handle
        ? { received: received - this.counted.received, uploaded: uploaded - this.counted.uploaded }
        : { received, uploaded };
    this.counted = { handle, received, uploaded };
    this.received += Math.max(0, deltas.received);
    this.uploaded += Math.max(0, deltas.uploaded);
    return deltas;
  }

  private reportTraffic({ received, uploaded }: { received: number; uploaded: number }) {
    if (received > 0) {
      this.emit("download", received);
    }
    if (uploaded > 0) {
      this.emit("upload", uploaded);
    }
  }

  async countLast(handle: number) {
    const status = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise(() => this.client.engine.torrent_status(handle)).pipe(
          Effect.timeout(lastStatusTimeout),
        ),
      ),
    );
    if (Result.isSuccess(status) && status.success.error === null) {
      this.reportTraffic(this.count(handle, status.success.data));
    }
  }

  private fail(error: Error) {
    if (this.destroyed || this.client.destroyed) {
      return;
    }
    using failed = new DisposableStack();
    failed.defer(() => this.destroy({ destroyStore: false }));
    this.emit("error", error);
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Each optional setting is stored on the torrent and forwarded to the live handle.
  configure(options: {
    downloadLimit?: number;
    uploadLimit?: number;
    strategy?: "rarest" | "sequential";
    superSeed?: boolean;
    priorities?: number[];
  }) {
    if (options.downloadLimit !== undefined || options.uploadLimit !== undefined) {
      // Limits belong to the torrent: a magnet restarts on a new handle once its metadata is known.
      this.limits = {
        download_limit_bytes_s:
          (options.downloadLimit ?? 0) > 0 ? (options.downloadLimit ?? -1) : -1,
        upload_limit_bytes_s: (options.uploadLimit ?? 0) > 0 ? (options.uploadLimit ?? -1) : -1,
      };
    }
    if (options.priorities) {
      this.priorities = options.priorities;
      for (const file of this.files) {
        file.priority = options.priorities[file.index] ?? file.priority;
      }
    }
    const { handle } = this;
    if (handle === null || this.destroyed) {
      return;
    }
    const { engine } = this.client;
    if (this.limits) {
      this.client.command("torrent rate limits", engine.set_rate_limits(this.limits, handle));
    }
    if (options.strategy && !this.seeding) {
      this.client.command(
        "sequential download",
        engine.set_sequential_download(handle, options.strategy === "sequential"),
      );
    }
    if (options.superSeed !== undefined) {
      this.client.command("super seeding", engine.set_super_seeding(handle, options.superSeed));
    }
    if (options.priorities && this.admitted && !this.seeding) {
      this.client.command("file priorities", this.applyPriorities(handle));
    }
  }

  setPriorities(priorities: FilePriority[], firstLast: boolean) {
    const reopened = this.files.some(
      ({ downloaded, index, length, priority }) =>
        priority === 0 && priorities[index] !== "skip" && downloaded < length,
    );
    this.priorities = priorities.map((priority) => priorityValues[priority]);
    for (const file of this.files) {
      file.priority = this.priorities[file.index] ?? file.priority;
    }
    this.firstLast = firstLast;
    if (this.handle === null || this.destroyed || this.seeding || !this.admitted) {
      return;
    }
    this.reopened ||= reopened;
    this.client.command("file priorities", this.selectFiles(this.handle));
  }

  get selecting() {
    return this.pendingSelections > 0;
  }

  private async selectFiles(handle: number) {
    const settled = await this.settlePriorities(handle);
    if (this.reopened && !this.selecting) {
      this.reopened = false;
      this.done = false;
      this.due = true;
    }
    if (settled.error && this.current(handle)) {
      this.accepted.clear();
      if (this.placing) {
        this.fail(engineError(settled.error));
      }
    }
    if (settled.error === null && !this.selecting && this.current(handle)) {
      this.emit("selected");
      this.accepted = new Set(this.placed?.flatMap((placed, index) => (placed ? [index] : [])));
    }
    return settled;
  }

  private current(handle: number) {
    return this.handle === handle && !this.destroyed && !this.client.destroyed;
  }

  private async settlePriorities(handle: number): Promise<{ error: SdkError | null }> {
    using selection = new DisposableStack();
    this.pendingSelections += 1;
    selection.defer(() => {
      this.pendingSelections -= 1;
    });
    const applied = await this.applyPriorities(handle);
    if (applied.error) {
      return applied;
    }
    while (this.current(handle)) {
      // biome-ignore lint/performance/noAwaitInLoops: Each attempt asks whether the engine still moves data between its files.
      const policy = await this.client.engine.file_policy(handle);
      if (policy.error) {
        return policy;
      }
      if (!(policy.data.pending || policy.data.applying)) {
        return await this.placeFiles(handle, policy.data);
      }
      await Bun.sleep(100);
    }
    return applied;
  }

  private async placeFiles(
    handle: number,
    { applied_priorities, error }: Pick<FilePolicySnapshot, "applied_priorities" | "error">,
  ) {
    if (error) {
      return { error };
    }
    this.placed = applied_priorities.map((priority) => priority > 0);
    if (!this.placing) {
      return { error };
    }
    this.moved = true;
    if (this.held) {
      this.placing = false;
      this.due = true;
      return { error };
    }
    const opened = await this.openTransfer(handle);
    this.placing = opened.error !== null;
    this.due = true;
    return opened;
  }

  async placement() {
    if (this.handle === null || this.seeding || !this.admitted) {
      return this.placed;
    }
    const policy = await this.client.engine.file_policy(this.handle);
    return policy.data?.applied_priorities.map((priority) => priority > 0) ?? this.placed;
  }

  /** The engine applies one priority change at a time and refuses the next until it settles. */
  private async applyPriorities(handle: number) {
    while (true) {
      // Read the current priorities on every attempt so a delayed change never overwrites a newer one.
      const priorities = this.files.map((file) => this.priorities?.[file.index] ?? file.priority);
      // biome-ignore lint/performance/noAwaitInLoops: Each attempt waits for the previous change to settle.
      const applied = await this.client.engine.set_file_priorities(handle, priorities, {
        first_last: this.firstLast,
      });
      if (!applied.error) {
        for (const [index, priority] of priorities.entries()) {
          if (priority > 0) {
            this.accepted.add(index);
          }
        }
      }
      if (applied.error?.code !== "FilePolicyBusy" || !this.current(handle)) {
        return applied;
      }
      await Bun.sleep(25);
    }
  }

  async holdsFile(index: number) {
    if (this.handle === null || this.seeding) {
      return true;
    }
    const policy = await this.client.engine.file_policy(this.handle);
    return policy.data?.applied_priorities[index] !== 0;
  }

  reserveRange(file: FileSnapshot, start: number, end: number) {
    if (this.handle === null || this.seeding) {
      return () => undefined;
    }
    const { handle } = this;
    const { engine } = this.client;
    // A reservation raises its pieces to streaming priority until it is released or expires.
    const reserved = (async () => {
      const result = await engine.reserve_range(handle, {
        file_index: file.index,
        length_bytes: BigInt(end - start + 1),
        offset_bytes: BigInt(start),
        ttl_ms: 90_000,
      });
      if (result.error) {
        if (!(this.done || this.refusedReservation)) {
          this.refusedReservation = true;
          const { code } = result.error;
          this.client.emit(
            "warning",
            new Error(`The torrent engine refused to prioritize playback: ${code}`),
          );
        }
        return null;
      }
      return result.data.token;
    })();
    let released = false;
    return () => {
      if (released || this.destroyed) {
        return;
      }
      released = true;
      this.client.command(
        "release range",
        (async () => {
          const token = await reserved;
          return token === null ? { error: null } : await engine.release_range(handle, token);
        })(),
      );
    };
  }

  addPeer(address: string, _source?: string) {
    const peer = URL.parse(`tcp://${address}`);
    if (!peer?.port) {
      return false;
    }
    const host = peer.hostname.replaceAll("[", "").replaceAll("]", "");
    if (!isIP(host) || Number(peer.port) < 1 || Number(peer.port) > 65_535) {
      return false;
    }
    this.manualPeers.add(address);
    const reachable =
      (this.admitted || this.placeholder) && !(this.paused || this.held || this.placing);
    if (this.handle !== null && reachable) {
      this.client.command("connect peer", this.client.engine.connect_peer(this.handle, address));
    }
    return true;
  }

  replaceTrackers(urls: string[]) {
    if (this.handle === null) {
      return;
    }
    const { handle } = this;
    const { engine } = this.client;
    this.client.command(
      "replace trackers",
      (async () => {
        const replaced = await engine.replace_trackers(
          handle,
          urls
            .filter((url) => !signaling.test(url))
            .slice(0, engineTrackersMax)
            .map((url) => ({ url })),
        );
        if (replaced.error) {
          return replaced;
        }
        // The new list is announced immediately, like libtorrent's replace_trackers.
        this.trackersDue = true;
        this.due = true;
        return await engine.reannounce(handle);
      })(),
    );
  }

  async reannounce() {
    if (this.destroyed || this.handle === null) {
      return false;
    }
    const result = await this.client.engine.reannounce(this.handle);
    for (const [url, signature] of this.trackerStates) {
      if (signature.startsWith("0:0:")) {
        this.trackerStates.delete(url);
      }
    }
    this.trackersDue = true;
    this.due = true;
    return result.error === null;
  }

  force(forced: boolean) {
    if (this.forced === forced) {
      return;
    }
    this.forced = forced;
    if (forced) {
      this.client.checkFirst(this);
    }
    if (this.handle !== null && this.ready && !this.paused) {
      this.queue(this.handle);
    }
  }

  private queue(handle: number) {
    const { engine } = this.client;
    const forced = this.client.force(this, this.forced);
    this.due = true;
    this.client.command(
      "queue",
      (async () => {
        const managed = await engine.set_auto_managed(handle, !forced);
        if (managed.error || !forced) {
          return managed;
        }
        const resumed = await engine.resume(handle);
        return resumed.error?.code === "TransferNotPaused" ? managed : resumed;
      })(),
    );
  }

  pause() {
    this.paused = true;
    if (this.handle === null) {
      return;
    }
    this.client.endCheck(this);
    this.client.force(this, false);
    // A user pause leaves the native queue first, otherwise the queue would resume the torrent.
    this.client.command("pause", this.client.engine.set_auto_managed(this.handle, false));
    this.client.command("pause", this.client.engine.pause(this.handle));
  }

  resume() {
    this.paused = false;
    this.client.checkFirst(this);
    if (this.handle === null) {
      return;
    }
    const { handle } = this;
    const { engine } = this.client;
    this.client.command(
      "resume",
      (async () => {
        const resumed = await engine.resume(handle);
        if (resumed.error && resumed.error.code !== "TransferNotPaused") {
          return resumed;
        }
        // Verification skipped missing files; priorities apply to running transfers only.
        if (this.masked) {
          const restored = await this.applyPriorities(handle);
          if (restored.error) {
            return restored;
          }
          this.masked = false;
          this.due = true;
        }
        // Resuming drops the contacts from the magnet link.
        if (!(this.held || this.placing)) {
          this.connectPeers(handle);
        }
        if (this.seeding && !this.ready) {
          return { error: null };
        }
        return await engine.set_auto_managed(handle, !this.client.force(this, this.forced));
      })(),
    );
  }

  destroy(options: { destroyStore: boolean }) {
    this.client.remove(this.infoHash, options, (error) => {
      if (error) {
        this.emit("error", error);
      }
    });
  }
}
