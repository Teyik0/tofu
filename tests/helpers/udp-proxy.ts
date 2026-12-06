import type { RemoteInfo, Socket as DatagramSocket } from "node:dgram";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import type { Socket } from "node:net";
import { connect, createServer, isIP } from "node:net";

// Linux reports ICMP errors for relayed datagrams on UDP sockets; like a real SOCKS5 proxy
// (RFC 1928), the association ends only with its TCP control connection.
const icmpErrors = new Set(["ECONNREFUSED", "EHOSTDOWN", "EHOSTUNREACH", "ENETUNREACH"]);

function canonicalAddress(host: string) {
  return isIP(host) === 6 ? new URL(`http://[${host}]`).hostname.slice(1, -1) : host;
}

function encodeAddress(host: string, port: number) {
  const family = isIP(host);
  const address = Buffer.alloc(family === 6 ? 19 : 7);
  address[0] = family === 6 ? 4 : 1;
  if (family === 6) {
    const [left = "", right = ""] = host.split("::");
    const head = left ? left.split(":") : [];
    const tail = right ? right.split(":") : [];
    const groups = [
      ...head,
      ...new Array<string>(8 - head.length - tail.length).fill("0"),
      ...tail,
    ];
    for (const [index, group] of groups.entries()) {
      address.writeUInt16BE(Number.parseInt(group, 16), 1 + index * 2);
    }
  } else {
    address.set(host.split(".").map(Number), 1);
  }
  address.writeUInt16BE(port, address.length - 2);
  return address;
}

function decodeAddress(packet: Buffer, offset: number) {
  const type = packet[offset];
  let start = offset + 1;
  let length = type === 1 ? 4 : 16;
  if (type === 3) {
    length = packet[offset + 1] ?? 0;
    start += 1;
  }
  if (![1, 3, 4].includes(type ?? -1) || length === 0 || packet.length < start + length + 2) {
    return;
  }
  const bytes = packet.subarray(start, start + length);
  let host = bytes.toString("utf8");
  if (type === 1) {
    host = [...bytes].join(".");
  } else if (type === 4) {
    host = canonicalAddress(
      Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2).toString(16)).join(":"),
    );
  }
  return { end: start + length + 2, host, port: packet.readUInt16BE(start + length) };
}

/** SOCKS5 TCP and UDP relay restricted to local fixture targets. */
export async function udpProxy(
  credentials = { password: "", username: "" },
  options: {
    hostname?: "127.0.0.1" | "::1";
    aliases?: Record<string, string>;
    incomingPeers?: boolean;
  } = {},
) {
  const hostname = options.hostname ?? "127.0.0.1";
  const family = hostname === "::1" ? 6 : 4;
  const aliases: Record<string, string> = { "tracker.invalid": "127.0.0.1", ...options.aliases };
  const sockets = new Set<Socket>();
  const datagrams = new Set<DatagramSocket>();
  const associations = new Map<Socket, DatagramSocket>();
  const relayPorts: number[] = [];
  const requests: {
    command: "connect" | "associate" | "udp";
    host: string;
    port: number;
    bytes?: number;
  }[] = [];
  const state = {
    associationAttempts: 0,
    reject: false,
    replies: "valid" as "valid" | "noise" | "drop" | "drop-announce",
  };
  const release = (socket: DatagramSocket) => {
    if (datagrams.delete(socket)) {
      socket.close();
    }
  };
  const rogue = createSocket(family === 6 ? "udp6" : "udp4");
  datagrams.add(rogue);
  // The rogue only sends forged replies to the client; like the relay sockets, it ignores the ICMP
  // reports those datagrams can trigger.
  rogue.on("error", (error: NodeJS.ErrnoException) => {
    if (!icmpErrors.has(error.code ?? "")) {
      throw error;
    }
  });
  const rogueListening = once(rogue, "listening");
  rogue.bind(0, hostname);
  await rogueListening;

  const server = createServer((socket) => {
    const upstreams = new Map<4 | 6, DatagramSocket>();
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      sockets.delete(socket);
      for (const upstream of upstreams.values()) {
        release(upstream);
      }
      associations.delete(socket);
    });
    const reply = async (packet: Buffer) => {
      for (const byte of packet) {
        if (socket.destroyed) {
          return;
        }
        socket.write(Buffer.from([byte]));
        // biome-ignore lint/performance/noAwaitInLoops: Exercise fragmented SOCKS command responses.
        await Bun.sleep(1);
      }
    };
    let stage = "greeting";
    let received = Buffer.alloc(0);
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: One bounded parser owns authentication and command handoff.
    const receive = (packet: Buffer) => {
      received = Buffer.concat([received, packet]);
      if (received.length > 16_384) {
        socket.destroy();
        return;
      }
      if (stage === "greeting") {
        const [, methods] = received;
        if (methods === undefined || received.length < methods + 2) {
          return;
        }
        const method = credentials.username || credentials.password ? 2 : 0;
        if (received[0] !== 5 || !received.subarray(2, methods + 2).includes(method)) {
          socket.end(Buffer.from([5, 255]));
          return;
        }
        received = received.subarray(methods + 2);
        stage = method === 2 ? "authentication" : "command";
        void reply(Buffer.from([5, method]));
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
        if (
          received[0] !== 1 ||
          received.toString("utf8", 2, userLength + 2) !== credentials.username ||
          received.toString("utf8", userLength + 3, userLength + passwordLength + 3) !==
            credentials.password
        ) {
          socket.end(Buffer.from([1, 1]));
          return;
        }
        received = received.subarray(userLength + passwordLength + 3);
        stage = "command";
        void reply(Buffer.from([1, 0]));
      }
      if (stage !== "command" || received.length < 5) {
        return;
      }
      const [, command] = received;
      if (received[0] !== 5 || received[2] !== 0) {
        socket.destroy();
        return;
      }
      const destination = decodeAddress(received, 3);
      if (!destination) {
        return;
      }
      const { host, port } = destination;
      if (command === 3) {
        state.associationAttempts += 1;
      }
      // biome-ignore lint/suspicious/noUnnecessaryConditions: Tests change rejection while connections are active.
      if (state.reject || !(command === 1 || command === 3)) {
        socket.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0]));
        return;
      }
      socket.removeListener("data", receive);
      if (command === 1) {
        requests.push({ command: "connect", host, port });
        socket.pause();
        const target = aliases[host] ?? (canonicalAddress(host) === "::1" ? "::1" : "127.0.0.1");
        const upstream = connect({ host: target, port });
        sockets.add(upstream);
        upstream.once("close", () => sockets.delete(upstream));
        upstream.once("error", () => {
          socket.destroy();
          upstream.destroy();
        });
        socket.once("close", () => upstream.destroy());
        upstream.once("connect", async () => {
          await reply(Buffer.concat([Buffer.from([5, 0, 0]), encodeAddress(target, port)]));
          if (socket.destroyed) {
            return;
          }
          if (received.length > destination.end) {
            upstream.write(received.subarray(destination.end));
          }
          socket.pipe(upstream);
          upstream.pipe(socket);
          socket.resume();
        });
        return;
      }
      requests.push({ command: "associate", host, port });
      const relay = createSocket(family === 6 ? "udp6" : "udp4");
      datagrams.add(relay);
      upstreams.set(family, relay);
      const datagramError = (error: NodeJS.ErrnoException) => {
        if (!icmpErrors.has(error.code ?? "")) {
          socket.destroy();
        }
      };
      relay.on("error", datagramError);
      let client: { address: string; port: number } | undefined;
      const remotes = new Set<string>();
      const deliver = (payload: Buffer, sender: RemoteInfo) => {
        if (!(
          client &&
          (options.incomingPeers ||
            remotes.has(`${canonicalAddress(sender.address)}:${sender.port}`))
        )) {
          return;
        }
        if (
          state.replies === "drop" ||
          (state.replies === "drop-announce" &&
            payload.length >= 4 &&
            payload.readUInt32BE(0) === 1)
        ) {
          return;
        }
        const response = Buffer.concat([
          Buffer.from([0, 0, 0]),
          encodeAddress(sender.address, sender.port),
          payload,
        ]);
        if (state.replies === "noise") {
          relay.send(Buffer.from([0, 0, 0, 99]), client.port, client.address);
          const fragmented = Buffer.from(response);
          fragmented[2] = 1;
          relay.send(fragmented, client.port, client.address);
          const reserved = Buffer.from(response);
          reserved[0] = 1;
          relay.send(reserved, client.port, client.address);
          rogue.send(response, client.port, client.address);
        } else {
          relay.send(response, client.port, client.address);
        }
      };
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keep family routing and frame-source validation together at the proxy boundary.
      relay.on("message", (frame, sender) => {
        const source = canonicalAddress(sender.address);
        if (frame.length > 65_507 || source !== hostname) {
          return;
        }
        if (client && (sender.port !== client.port || source !== client.address)) {
          deliver(frame, sender);
          return;
        }
        if (frame.length < 10 || frame[0] !== 0 || frame[1] !== 0 || frame[2] !== 0) {
          return;
        }
        const target = decodeAddress(frame, 3);
        if (!target) {
          return;
        }
        const targetHost = canonicalAddress(aliases[target.host] ?? target.host);
        if (!(targetHost === "127.0.0.1" || targetHost === "::1")) {
          return;
        }
        client = { address: source, port: sender.port };
        remotes.add(`${targetHost}:${target.port}`);
        requests.push({
          bytes: frame.length - target.end,
          command: "udp",
          host: target.host,
          port: target.port,
        });
        const targetFamily = targetHost === "::1" ? 6 : 4;
        let upstream = upstreams.get(targetFamily);
        if (!upstream) {
          upstream = createSocket(targetFamily === 6 ? "udp6" : "udp4");
          datagrams.add(upstream);
          upstreams.set(targetFamily, upstream);
          upstream.on("error", datagramError);
          const sending = upstream;
          upstream.once("listening", () => relayPorts.push(sending.address().port));
          upstream.on("message", deliver);
        }
        upstream.send(frame.subarray(target.end), target.port, targetHost);
      });
      relay.once("listening", async () => {
        if (socket.destroyed) {
          release(relay);
          return;
        }
        associations.set(socket, relay);
        const relayPort = relay.address().port;
        relayPorts.push(relayPort);
        await reply(Buffer.concat([Buffer.from([5, 0, 0]), encodeAddress(hostname, relayPort)]));
      });
      relay.bind(0, hostname);
    };
    socket.on("data", receive);
  });
  const listening = once(server, "listening");
  server.listen(0, hostname);
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The SOCKS fixture did not allocate a TCP port");
  }
  return {
    associations,
    disconnectAssociations() {
      for (const socket of associations.keys()) {
        socket.destroy();
      }
    },
    port: address.port,
    relayPorts,
    requests,
    state,
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      for (const socket of datagrams) {
        release(socket);
      }
    },
  };
}
