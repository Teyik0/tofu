import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { once } from "node:events";

/** A real BEP 15 tracker; every datagram records the physical sender. */
export async function udpTracker(peerPort: number, hostname: "127.0.0.1" | "::1" = "127.0.0.1") {
  const ipv6 = hostname === "::1";
  const socket = createSocket(ipv6 ? "udp6" : "udp4");
  const state = { peerPort };
  const requests: {
    action: "connect" | "announce" | "scrape";
    address: string;
    port: number;
    infoHash?: string;
    event?: number;
    announcedPort?: number;
  }[] = [];
  const connection = randomBytes(8);
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Decode the three BEP 15 actions and build family-specific responses at the native boundary.
  socket.on("message", (packet, remote) => {
    if (packet.length < 16 || packet.length > 4096) {
      return;
    }
    const action = packet.readUInt32BE(8);
    const transaction = packet.readUInt32BE(12);
    if (action === 0 && packet.subarray(0, 8).toString("hex") === "0000041727101980") {
      requests.push({ action: "connect", address: remote.address, port: remote.port });
      const reply = Buffer.alloc(16);
      reply.writeUInt32BE(transaction, 4);
      connection.copy(reply, 8);
      socket.send(reply, remote.port, remote.address);
      return;
    }
    if (!packet.subarray(0, 8).equals(connection)) {
      return;
    }
    if (action === 1 && packet.length >= 98) {
      requests.push({
        action: "announce",
        address: remote.address,
        announcedPort: packet.readUInt16BE(96),
        event: packet.readUInt32BE(80),
        infoHash: packet.subarray(16, 36).toString("hex"),
        port: remote.port,
      });
      const peerSize = ipv6 ? 18 : 6;
      const reply = Buffer.alloc(20 + (state.peerPort > 0 ? peerSize : 0));
      reply.writeUInt32BE(1, 0);
      reply.writeUInt32BE(transaction, 4);
      reply.writeUInt32BE(60, 8);
      reply.writeUInt32BE(state.peerPort > 0 ? 1 : 0, 16);
      if (state.peerPort > 0) {
        if (ipv6) {
          reply[35] = 1;
        } else {
          reply.set([127, 0, 0, 1], 20);
        }
        reply.writeUInt16BE(state.peerPort, ipv6 ? 36 : 24);
      }
      socket.send(reply, remote.port, remote.address);
    } else if (action === 2 && packet.length >= 36) {
      requests.push({
        action: "scrape",
        address: remote.address,
        infoHash: packet.subarray(16, 36).toString("hex"),
        port: remote.port,
      });
      const reply = Buffer.alloc(20);
      reply.writeUInt32BE(2, 0);
      reply.writeUInt32BE(transaction, 4);
      reply.writeUInt32BE(1, 8);
      socket.send(reply, remote.port, remote.address);
    }
  });
  const listening = once(socket, "listening");
  socket.bind(0, hostname);
  await listening;
  const { port } = socket.address();
  return {
    port,
    requests,
    state,
    url: `udp://${ipv6 ? "[::1]" : hostname}:${port}/announce`,
    async [Symbol.asyncDispose]() {
      await new Promise<void>((resolve) => socket.close(resolve));
    },
  };
}
