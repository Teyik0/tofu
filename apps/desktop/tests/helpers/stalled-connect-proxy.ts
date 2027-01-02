import { once } from "node:events";
import type { Socket } from "node:net";
import { createServer } from "node:net";

/** Accepts a real HTTP CONNECT request without completing its proxy handshake. */
export async function stalledConnectProxy() {
  await using startup = new AsyncDisposableStack();
  const sockets = new Set<Socket>();
  const state = { connections: 0, requests: [] as string[] };
  const server = createServer((socket) => {
    sockets.add(socket);
    state.connections += 1;
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      sockets.delete(socket);
      state.connections -= 1;
    });
    let header = "";
    const receive = (packet: Buffer) => {
      header += packet.toString("latin1");
      if (header.length > 16_384) {
        socket.destroy();
        return;
      }
      if (header.includes("\r\n\r\n")) {
        state.requests.push(header.split("\r\n")[0] ?? "");
        socket.off("data", receive);
      }
    };
    socket.on("data", receive);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  startup.defer(() => new Promise<void>((resolve) => server.close(() => resolve())));
  startup.defer(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The stalled proxy did not allocate a TCP port");
  }
  const resources = startup.move();
  return {
    port: address.port,
    state,
    [Symbol.asyncDispose]: resources.disposeAsync.bind(resources),
  };
}
