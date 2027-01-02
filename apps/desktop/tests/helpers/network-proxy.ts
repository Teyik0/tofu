import { once } from "node:events";
import type { Socket } from "node:net";
import { connect, createServer } from "node:net";

import parseTorrent, { toTorrentFile } from "parse-torrent";

import type { peer } from "./peer";

const connectRequest = /^CONNECT (?<authority>[^\s]+) HTTP\/1\.[01]\r?$/mu;
const forwardRequest = /^(?<method>[A-Z]+) (?<target>http:\/\/[^\s]+) HTTP\/1\.[01]\r?$/mu;
const proxyAuthorization =
  /(?:^|\r\n)proxy-authorization:\s*Basic\s+(?<credentials>[^\r\n]+)\r?$/imu;
const proxyOnlyHeader = /^proxy-(?:authorization|connection):/iu;
const byteRange = /^bytes=(?<start>\d+)-(?<end>\d+)$/u;

/** A real local tunnel proxy; targets stay on loopback and every connection is recorded. */
export async function torrentProxy(
  type: "http" | "socks5",
  credentials: { username: string; password: string } = { password: "", username: "" },
) {
  const sockets = new Set<Socket>();
  const requests: { host: string; port: number }[] = [];
  const state = { fragment: type === "socks5", reject: false };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    const reply = async (bytes: Uint8Array) => {
      if (!state.fragment) {
        socket.write(bytes);
        return;
      }
      for (let offset = 0; offset < bytes.length; offset += 1) {
        if (socket.destroyed) {
          return;
        }
        socket.write(bytes.subarray(offset, offset + 1));
        // biome-ignore lint/performance/noAwaitInLoops: Delay individual bytes to exercise fragmented protocol replies.
        await Bun.sleep(2);
      }
    };
    let buffer = Buffer.alloc(0);
    let stage = type === "http" ? "http" : "greeting";
    const tunnel = (host: string, port: number, consumed: number, forwarded?: string) => {
      requests.push({ host, port });
      socket.removeListener("data", receive);
      // biome-ignore lint/suspicious/noUnnecessaryConditions: Callers change the public fixture control between requests.
      if (state.reject) {
        socket.end(
          type === "http"
            ? "HTTP/1.1 502 Refused\r\n\r\n"
            : Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]),
        );
        return;
      }
      socket.pause();
      const upstream = connect({ host: "127.0.0.1", port });
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      upstream.once("error", () => {
        socket.destroy();
        upstream.destroy();
      });
      socket.once("close", () => upstream.destroy());
      upstream.once("connect", async () => {
        if (forwarded) {
          upstream.write(forwarded);
        } else {
          await reply(
            type === "http"
              ? Buffer.from("HTTP/1.1 200 Connected\r\n\r\n")
              : Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]),
          );
        }
        if (socket.destroyed) {
          return;
        }
        if (buffer.length > consumed) {
          upstream.write(buffer.subarray(consumed));
        }
        socket.pipe(upstream);
        upstream.pipe(socket);
        socket.resume();
      });
    };
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Decode split HTTP/SOCKS handshakes in one bounded connection state machine.
    const receive = (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 16_384) {
        socket.destroy();
        return;
      }
      if (stage === "http") {
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) {
          return;
        }
        const headers = buffer.toString("latin1", 0, end);
        const authority = connectRequest.exec(headers)?.groups?.authority;
        const forwarded = forwardRequest.exec(headers);
        const authentication = Buffer.from(
          `${credentials.username}:${credentials.password}`,
        ).toString("base64");
        if (
          !(authority || forwarded) ||
          ((credentials.username || credentials.password) &&
            proxyAuthorization.exec(headers)?.groups?.credentials !== authentication)
        ) {
          socket.end("HTTP/1.1 407 Authentication required\r\n\r\n");
          return;
        }
        const target = new URL(
          authority ? `http://${authority}` : (forwarded?.groups?.target ?? ""),
        );
        const forwardHeaders = forwarded
          ? `${forwarded.groups?.method} ${target.pathname}${target.search} HTTP/1.1\r\n${headers
              .split("\r\n")
              .slice(1)
              .filter((header) => !proxyOnlyHeader.test(header))
              .join("\r\n")}\r\n\r\n`
          : undefined;
        tunnel(target.hostname, Number(target.port || 80), end + 4, forwardHeaders);
        return;
      }
      if (stage === "greeting") {
        const [, count] = buffer;
        if (count === undefined || buffer.length < count + 2) {
          return;
        }
        const method = credentials.username || credentials.password ? 2 : 0;
        if (buffer[0] !== 5 || !buffer.subarray(2, count + 2).includes(method)) {
          socket.end(Buffer.from([5, 255]));
          return;
        }
        void reply(Buffer.from([5, method]));
        buffer = buffer.subarray(count + 2);
        stage = method === 2 ? "authentication" : "request";
      }
      if (stage === "authentication") {
        const [, userLength] = buffer;
        if (userLength === undefined || buffer.length < userLength + 3) {
          return;
        }
        const passwordLength = buffer[userLength + 2] ?? 0;
        if (buffer.length < userLength + passwordLength + 3) {
          return;
        }
        const username = buffer.toString("utf8", 2, userLength + 2);
        const password = buffer.toString("utf8", userLength + 3, userLength + passwordLength + 3);
        if (username !== credentials.username || password !== credentials.password) {
          socket.end(Buffer.from([1, 1]));
          return;
        }
        void reply(Buffer.from([1, 0]));
        buffer = buffer.subarray(userLength + passwordLength + 3);
        stage = "request";
      }
      if (stage !== "request" || buffer.length < 5) {
        return;
      }
      const [, , , addressType] = buffer;
      let length = buffer[4] ?? 0;
      if (addressType === 1) {
        length = 4;
      } else if (addressType === 4) {
        length = 16;
      }
      const offset = addressType === 3 ? 5 : 4;
      if (buffer.length < offset + length + 2) {
        return;
      }
      if (buffer[1] !== 1 || ![1, 3, 4].includes(addressType ?? 0)) {
        socket.destroy();
        return;
      }
      const address = buffer.subarray(offset, offset + length);
      let host = address.toString();
      if (addressType === 1) {
        host = [...address].join(".");
      } else if (addressType === 4) {
        host = Array.from({ length: 8 }, (_, index) =>
          address.readUInt16BE(index * 2).toString(16),
        ).join(":");
      }
      tunnel(host, buffer.readUInt16BE(offset + length), offset + length + 2);
    };
    socket.on("data", receive);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The proxy did not open a TCP port");
  }
  return {
    port: address.port,
    requests,
    state,
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export function torrentHttpSource(bytes: Uint8Array) {
  const requests: string[] = [];
  const server = Bun.serve({
    fetch: (request) => {
      requests.push(request.url);
      return new Response(new Uint8Array(bytes));
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  return {
    port: server.port,
    requests,
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}

/** Hosts all three HTTP BitTorrent entry points behind names resolved only by the real proxy. */
export async function torrentHttpTransports(source: Awaited<ReturnType<typeof peer>>) {
  const requests: string[] = [];
  let metadata = new Uint8Array();
  const server = Bun.serve({
    fetch(request): Response {
      const url = new URL(request.url);
      requests.push(request.url);
      if (url.pathname === "/xs") {
        return Response.redirect(`http://metadata.invalid:${server.port}/metadata`, 302);
      }
      if (url.pathname === "/metadata") {
        return new Response(new Uint8Array(metadata));
      }
      if (url.pathname === "/announce") {
        return new Response("d8:intervali60e5:peers0:e");
      }
      if (url.pathname === "/content") {
        const range = byteRange.exec(request.headers.get("range") ?? "");
        const start = range ? Number(range.groups?.start) : 0;
        const end = range ? Number(range.groups?.end) : source.bytes.length - 1;
        return new Response(new Uint8Array(source.bytes.subarray(start, end + 1)), {
          headers: {
            "accept-ranges": "bytes",
            "content-length": String(end - start + 1),
            "content-range": `bytes ${start}-${end}/${source.bytes.length}`,
          },
          status: range ? 206 : 200,
        });
      }
      return new Response("Not found", { status: 404 });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  const parsed = await parseTorrent(source.torrentFile);
  parsed.announce = [`http://tracker.invalid:${server.port}/announce`];
  parsed.urlList = [`http://webseed.invalid:${server.port}/content`];
  metadata = new Uint8Array(toTorrentFile(parsed));
  const magnet = new URLSearchParams({
    tr: parsed.announce[0] ?? "",
    ws: parsed.urlList[0] ?? "",
    xs: `http://source.invalid:${server.port}/xs`,
  });
  const direct = new URLSearchParams({
    tr: `http://127.0.0.1:${server.port}/announce`,
    xs: `http://source.invalid:${server.port}/xs`,
  });
  return {
    directMagnet: `magnet:?xt=urn:btih:${source.id}&${direct}`,
    magnet: `magnet:?xt=urn:btih:${source.id}&${magnet}`,
    requests,
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}

export async function torrentPortOpen(port: number) {
  return await new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

/** Delivers HTTP headers and part of a tracker body before the real connection drops. */
export async function interruptedTracker() {
  const sockets = new Set<Socket>();
  const state = { requests: 0 };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    socket.once("data", () => {
      state.requests += 1;
      socket.write(
        "HTTP/1.1 200 OK\r\nContent-Length: 512\r\nConnection: close\r\n\r\nd8:intervali60e",
      );
      const timer = setTimeout(() => socket.destroy(), 50);
      socket.once("close", () => clearTimeout(timer));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The tracker fixture did not allocate a TCP port");
  }
  return {
    state,
    url: `http://127.0.0.1:${address.port}/announce`,
    async [Symbol.asyncDispose]() {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}
