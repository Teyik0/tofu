import { randomBytes } from "node:crypto";
import { connect } from "node:net";

function frame(id: number, ...values: number[]) {
  const message = Buffer.alloc(5 + values.length * 4);
  message.writeUInt32BE(message.length - 4);
  message[4] = id;
  for (const [index, value] of values.entries()) {
    message.writeUInt32BE(value, 5 + index * 4);
  }
  return message;
}

export async function requestPiece(
  port: number,
  infoHash: string,
  piece: { index: number; length: number },
) {
  const answer = Promise.withResolvers<Uint8Array | null>();
  const socket = connect(port, "127.0.0.1");
  const timeout = setTimeout(
    () => answer.reject(new Error("The seed neither sent nor refused the piece")),
    30_000,
  );
  let incoming = Buffer.alloc(0);
  let greeted = false;
  let requested = false;
  socket.once("connect", () => {
    const handshake = Buffer.alloc(68);
    handshake[0] = 19;
    handshake.write("BitTorrent protocol", 1);
    handshake.set(Buffer.from(infoHash, "hex"), 28);
    handshake.set(randomBytes(20), 48);
    socket.write(handshake);
  });
  socket.on("error", () => socket.destroy());
  socket.once("close", () => {
    if (requested) {
      answer.resolve(null);
    } else {
      answer.reject(new Error("The seed closed the connection before the request"));
    }
  });
  socket.on("data", (bytes) => {
    incoming = Buffer.concat([incoming, Buffer.from(bytes)]);
    if (!greeted && incoming.length >= 68) {
      greeted = true;
      incoming = incoming.subarray(68);
      socket.write(frame(2));
    }
    while (greeted && incoming.length >= 4 && incoming.length >= incoming.readUInt32BE(0) + 4) {
      const message = incoming.subarray(4, incoming.readUInt32BE(0) + 4);
      incoming = incoming.subarray(message.length + 4);
      if (message[0] === 1 && !requested) {
        requested = true;
        socket.write(frame(6, piece.index, 0, piece.length));
      } else if (message[0] === 7 && message.readUInt32BE(1) === piece.index) {
        answer.resolve(new Uint8Array(message.subarray(9)));
      }
    }
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => {
    clearTimeout(timeout);
    socket.destroy();
  });
  return await answer.promise;
}
