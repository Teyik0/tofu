import { randomBytes } from "node:crypto";
import type { RemoteInfo } from "node:dgram";
import { createSocket } from "node:dgram";
import { once } from "node:events";

const { default: bencode } = await import(Bun.resolveSync("bencode", import.meta.dir));

interface DHTMessage {
  a?: {
    id?: Uint8Array;
    info_hash?: Uint8Array;
    token?: Uint8Array;
    port?: number;
    implied_port?: number;
  };
  q?: Uint8Array;
  r?: { id?: Uint8Array; token?: Uint8Array };
  t: Uint8Array;
  y: Uint8Array;
}

/** A local BEP 5 node that accepts real token-based peer announcements over UDP. */
export async function dhtNetwork(family: 4 | 6) {
  await using startup = new AsyncDisposableStack();
  const hostname = family === 6 ? "::1" : "127.0.0.1";
  const errors: Error[] = [];
  const nodeId = randomBytes(20);
  const token = randomBytes(8);
  const published = new Map<string, Buffer[]>();
  const node = createSocket(family === 6 ? "udp6" : "udp4");
  startup.defer(() => new Promise<void>((resolve) => node.close(() => resolve())));
  node.on("error", (error) => errors.push(error));
  const queries: { type: string; sourcePort: number; infoHash?: string }[] = [];
  const announces: { host: string; port: number; infoHash: string }[] = [];
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Handle the bounded local BEP 5 query/announce exchange in one UDP callback.
  node.on("message", (packet, remote: RemoteInfo) => {
    try {
      const message: DHTMessage = bencode.decode(packet);
      if (Buffer.from(message.y).toString() !== "q") {
        return;
      }
      const method = Buffer.from(message.q ?? []).toString();
      const hash = Buffer.from(message.a?.info_hash ?? []).toString("hex");
      queries.push({ sourcePort: remote.port, type: method, ...(hash ? { infoHash: hash } : {}) });
      const response: Record<string, unknown> = { id: nodeId };
      if (method === "find_node" || method === "get_peers") {
        const contact = Buffer.alloc(family === 6 ? 38 : 26);
        contact.set(nodeId);
        if (family === 6) {
          contact[35] = 1;
        } else {
          contact.set([127, 0, 0, 1], 20);
        }
        contact.writeUInt16BE(node.address().port, contact.length - 2);
        response[family === 6 ? "nodes6" : "nodes"] = contact;
      }
      if (method === "get_peers") {
        response.token = token;
        const values = published.get(hash);
        if (values?.length) {
          response.values = values;
        }
      }
      if (method === "announce_peer") {
        if (!Buffer.from(message.a?.token ?? []).equals(token)) {
          return;
        }
        const peerPort = message.a?.implied_port ? remote.port : message.a?.port;
        if (!(peerPort && hash)) {
          return;
        }
        const endpoint = Buffer.alloc(family === 6 ? 18 : 6);
        if (family === 6) {
          endpoint[15] = 1;
        } else {
          endpoint.set([127, 0, 0, 1]);
        }
        endpoint.writeUInt16BE(peerPort, endpoint.length - 2);
        published.set(hash, [...(published.get(hash) ?? []), endpoint]);
        announces.push({ host: remote.address, infoHash: hash, port: peerPort });
      }
      node.send(
        Buffer.from(bencode.encode({ r: response, t: message.t, y: "r" })),
        remote.port,
        remote.address,
      );
    } catch (error) {
      errors.push(error instanceof Error ? error : new Error(String(error)));
    }
  });
  const listening = once(node, "listening");
  node.bind(0, hostname);
  await listening;
  const { port } = node.address();
  const resources = startup.move();
  return {
    announces,
    errors,
    hostname,
    port,
    async publish(infoHash: string, peerPort: number) {
      await using pending = new AsyncDisposableStack();
      const publisher = createSocket(family === 6 ? "udp6" : "udp4");
      pending.defer(() => new Promise<void>((resolve) => publisher.close(() => resolve())));
      const publisherListening = once(publisher, "listening");
      publisher.bind(0, hostname);
      await publisherListening;
      const query = async (method: string, arguments_: Record<string, unknown>) => {
        const transaction = randomBytes(2);
        const incoming = once(publisher, "message", { signal: AbortSignal.timeout(5000) });
        publisher.send(
          Buffer.from(
            bencode.encode({
              a: { ...arguments_, id: randomBytes(20) },
              q: method,
              t: transaction,
              y: "q",
            }),
          ),
          port,
          hostname,
        );
        const [response] = await incoming;
        const decoded: DHTMessage = bencode.decode(response);
        if (!Buffer.from(decoded.t).equals(transaction)) {
          throw new Error("Unexpected DHT transaction");
        }
        return decoded.r;
      };
      const found = await query("get_peers", { info_hash: Buffer.from(infoHash, "hex") });
      if (!found?.token) {
        throw new Error("DHT node did not return an announce token");
      }
      await query("announce_peer", {
        info_hash: Buffer.from(infoHash, "hex"),
        port: peerPort,
        token: found.token,
      });
    },
    queries,
    [Symbol.asyncDispose]: resources.disposeAsync.bind(resources),
  };
}

/** A JSON DNS endpoint; the SOCKS fixture routes resolver.invalid here over its real CONNECT tunnel. */
export function dhtResolver() {
  const requests: { name: string; type: string }[] = [];
  const server = Bun.serve({
    fetch(request) {
      const query = new URL(request.url);
      const name = query.searchParams.get("name") ?? "";
      const type = query.searchParams.get("type") ?? "";
      requests.push({ name, type });
      if (name !== "dht.libtorrent.org") {
        return Response.json({ Answer: [], Status: 3 });
      }
      const ipv6 = type === "AAAA" || type === "28";
      return Response.json({
        Answer: [{ data: ipv6 ? "::1" : "127.0.0.1", name, TTL: 60, type: ipv6 ? 28 : 1 }],
        Status: 0,
      });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  return {
    requests,
    url: `http://resolver.invalid:${server.port}/dns-query`,
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}

export async function ipv6LoopbackAvailable() {
  try {
    const socket = await Bun.udpSocket({ hostname: "::1", port: 0 });
    socket.close();
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["EAFNOSUPPORT", "EADDRNOTAVAIL", "EPROTONOSUPPORT"].includes(String(error.code))
    ) {
      return false;
    }
    throw error;
  }
}
