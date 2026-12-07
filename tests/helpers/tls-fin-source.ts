import { once } from "node:events";
import type { Socket } from "node:net";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";

/** Sends a complete HTTPS response, then closes TCP without a TLS close-notify. */
export async function tlsFinSource(directory: string, metadata: Uint8Array) {
  await using startup = new AsyncDisposableStack();
  const sockets = new Set<Socket>();
  const state = { finished: 0, requests: 0 };
  let responsePending = false;
  const server = createTlsServer(
    {
      cert: await Bun.file(join(directory, "server.pem")).text(),
      key: await Bun.file(join(directory, "server-key.pem")).text(),
      maxVersion: "TLSv1.2",
    },
    (socket) => {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => sockets.delete(socket));
      socket.once("data", () => {
        state.requests += 1;
        responsePending = true;
        socket.write(
          Buffer.concat([
            Buffer.from(
              `HTTP/1.1 200 OK\r\nContent-Length: ${metadata.length}\r\nConnection: keep-alive\r\n\r\n`,
            ),
            metadata,
          ]),
        );
      });
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  startup.defer(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The TLS fixture did not allocate a TCP port");
  }
  const relay = createServer({ allowHalfOpen: true }, (client) => {
    const upstream = connect(address.port, "127.0.0.1");
    sockets.add(client);
    sockets.add(upstream);
    client.on("error", () => client.destroy());
    upstream.on("error", () => upstream.destroy());
    client.once("close", () => {
      sockets.delete(client);
      upstream.destroy();
    });
    upstream.once("close", () => sockets.delete(upstream));
    client.pipe(upstream);
    let incoming = Buffer.alloc(0);
    upstream.on("data", (packet: Buffer) => {
      incoming = Buffer.concat([incoming, packet]);
      while (!client.writableEnded && incoming.length >= 5) {
        const size = 5 + incoming.readUInt16BE(3);
        if (incoming.length < size) {
          return;
        }
        const record = incoming.subarray(0, size);
        incoming = incoming.subarray(size);
        if (responsePending && record[0] === 23) {
          responsePending = false;
          client.end(record, () => {
            state.finished += 1;
          });
        } else {
          client.write(record);
        }
      }
    });
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  startup.defer(() => new Promise<void>((resolve) => relay.close(() => resolve())));
  startup.defer(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
  });
  const endpoint = relay.address();
  if (!endpoint || typeof endpoint === "string") {
    throw new Error("The TLS relay did not allocate a TCP port");
  }
  const resources = startup.move();
  return {
    state,
    url: `https://127.0.0.1:${endpoint.port}/source.torrent`,
    [Symbol.asyncDispose]: resources.disposeAsync.bind(resources),
  };
}
