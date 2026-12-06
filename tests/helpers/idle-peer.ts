import { randomBytes } from "node:crypto";
import { connect } from "node:net";

import parseTorrent from "parse-torrent";

const { default: bencode } = await import(Bun.resolveSync("bencode", import.meta.dir));

/** Exchanges real BEP 9 metadata messages without requesting file payload. */
export async function idlePeer(metadata: Uint8Array, address: string) {
  const parsed = await parseTorrent(metadata);
  const endpoint = new URL(`tcp://${address}`);
  const socket = connect(
    Number(endpoint.port),
    endpoint.hostname.replaceAll("[", "").replaceAll("]", ""),
  );
  const resources = new AsyncDisposableStack();
  resources.defer(() => {
    socket.destroy();
  });
  const state = {
    connected: false,
    error: null as Error | null,
    metadataReplyBytes: 0,
    payloadBytes: 0,
  };
  const ready = Promise.withResolvers<void>();
  const timeout = setTimeout(
    () => ready.reject(new Error("The metadata peer did not connect")),
    10_000,
  );
  resources.defer(() => clearTimeout(timeout));
  let incoming = Buffer.alloc(0);
  let handshake = false;
  let extension = 0;
  socket.on("error", (error) => {
    state.connected = false;
    if (!("code" in error && error.code === "ECONNRESET")) {
      state.error = error;
      ready.reject(error);
    }
  });
  socket.once("close", () => {
    state.connected = false;
    ready.reject(new Error("The metadata peer disconnected before its handshake"));
  });
  socket.once("connect", () => {
    const packet = Buffer.alloc(68);
    packet[0] = 19;
    packet.write("BitTorrent protocol", 1);
    packet[25] = 16;
    packet.set(Buffer.from(parsed.infoHash, "hex"), 28);
    packet.set(randomBytes(20), 48);
    socket.write(packet);
    const message = Buffer.from(
      bencode.encode({ m: { ut_metadata: 1 }, v: "Tofu protocol fixture" }),
    );
    const frame = Buffer.alloc(message.length + 6);
    frame.writeUInt32BE(message.length + 2);
    frame[4] = 20;
    frame.set(message, 6);
    socket.write(frame);
  });
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Decode the handshake and bounded BEP 9 frames across arbitrary TCP packet boundaries.
  socket.on("data", (bytes) => {
    try {
      incoming = Buffer.concat([incoming, typeof bytes === "string" ? Buffer.from(bytes) : bytes]);
      if (!handshake) {
        if (incoming.length < 68) {
          return;
        }
        if (
          incoming[0] !== 19 ||
          incoming.subarray(1, 20).toString() !== "BitTorrent protocol" ||
          !incoming.subarray(28, 48).equals(Buffer.from(parsed.infoHash, "hex"))
        ) {
          throw new Error("The metadata peer returned an invalid handshake");
        }
        handshake = true;
        state.connected = true;
        incoming = incoming.subarray(68);
      }
      while (incoming.length >= 4) {
        const length = incoming.readUInt32BE(0);
        if (length > 1024 * 1024) {
          throw new Error("The metadata peer exceeded the message limit");
        }
        if (incoming.length < length + 4) {
          return;
        }
        const packet = incoming.subarray(4, length + 4);
        incoming = incoming.subarray(length + 4);
        if (packet[0] === 7 && packet.length >= 9) {
          state.payloadBytes += packet.length - 9;
        }
        if (packet[0] !== 20 || packet.length < 3) {
          continue;
        }
        const message: { m?: { ut_metadata?: number }; msg_type?: number } = bencode.decode(
          packet.subarray(2),
        );
        if (packet[1] === 0 && message.m?.ut_metadata) {
          extension = message.m.ut_metadata;
          if (!Number.isInteger(extension) || extension < 1 || extension > 255) {
            throw new Error("The metadata peer returned an invalid extension identifier");
          }
          clearTimeout(timeout);
          ready.resolve();
        } else if (packet[1] === 1 && message.msg_type === 1) {
          state.metadataReplyBytes += packet.length - 2 - bencode.decode.position;
        }
      }
    } catch (error) {
      state.error = error instanceof Error ? error : new Error(String(error));
      ready.reject(state.error);
      socket.destroy();
    }
  });
  const requests = setInterval(() => {
    if (socket.readyState !== "open" || extension < 1) {
      return;
    }
    const message = Buffer.from(bencode.encode({ msg_type: 0, piece: 0 }));
    const frame = Buffer.alloc(message.length + 6);
    frame.writeUInt32BE(message.length + 2);
    frame[4] = 20;
    frame[5] = extension;
    frame.set(message, 6);
    socket.write(frame);
  }, 200);
  resources.defer(() => clearInterval(requests));
  try {
    await ready.promise;
    return { state, [Symbol.asyncDispose]: resources.disposeAsync.bind(resources) };
  } catch (error) {
    await resources.disposeAsync();
    throw error;
  }
}
