import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create_engine } from "@zigtorrent/sdk";
import type { Engine } from "@zigtorrent/sdk";
import parseTorrent, { toMagnetURI } from "parse-torrent";

import { waitFor } from "./poll";

let shared: { engine: Promise<Engine>; users: number } | undefined;
let closing: Promise<unknown> = Promise.resolve();

async function openEngine() {
  await Promise.allSettled([closing]);
  const opened = await create_engine({ network_autostart: false, transfers_limit: 8 });
  if (opened.error) {
    throw opened.error;
  }
  return opened.data;
}

export async function fixtureEngine() {
  shared ??= { engine: openEngine(), users: 0 };
  const current = shared;
  current.users += 1;
  const lease = new AsyncDisposableStack();
  lease.defer(async () => {
    current.users -= 1;
    if (current.users > 0) {
      return;
    }
    if (shared === current) {
      shared = undefined;
    }
    closing = (async () => {
      const [settled] = await Promise.allSettled([current.engine]);
      if (settled.status === "fulfilled") {
        await settled.value.close();
      }
    })();
    await closing;
  });
  const [opened] = await Promise.allSettled([current.engine]);
  if (opened.status === "rejected") {
    await lease.disposeAsync();
    throw opened.reason;
  }
  return { engine: opened.value, lease };
}

export async function peer(
  length?: number,
  filename?: string,
  options: {
    bindAddress?: string;
    bytes?: Buffer<ArrayBuffer>;
    files?: Record<string, Uint8Array>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "tofu-peer-"));
  await using startup = new AsyncDisposableStack();
  startup.defer(() => rm(directory, { force: true, recursive: true }));
  const bytes = options.bytes ?? randomBytes(length ?? 65_536);
  const name = filename ?? "Example - 01.mkv";
  const source = join(directory, name);
  await Promise.all(
    Object.entries(options.files ?? { "": bytes }).map(([path, content]) =>
      Bun.write(join(source, path), content),
    ),
  );
  const { engine, lease } = await fixtureEngine();
  startup.use(lease);
  const created = await engine.create_torrent({
    created_by: "Tofu integration fixture",
    path: source,
    piece_length_bytes: 16_384,
  });
  if (created.error) {
    throw created.error;
  }
  const torrentFile = created.data;
  const parsed = await parseTorrent(torrentFile);
  const host = options.bindAddress ?? "127.0.0.1";
  const endpoint = host.includes(":") ? `[${host}]` : host;
  const started = await engine.start_seed({
    listen_address: `${endpoint}:0`,
    source_path: source,
    torrent: torrentFile,
  });
  if (started.error) {
    throw started.error;
  }
  startup.defer(async () => {
    await engine.remove(started.data);
  });
  const snapshot = await waitFor(
    async () => {
      const result = await engine.snapshot(started.data);
      if (result.error) {
        throw result.error;
      }
      if (result.data.error) {
        throw result.data.error;
      }
      return result.data;
    },
    (current) => current.listening && current.phase === "seeding",
  );
  const resources = startup.move();
  const address = `${endpoint}:${snapshot.bound_address?.split(":").pop()}`;
  return {
    address,
    bytes,
    filename: name,
    id: parsed.infoHash,
    magnet: `${toMagnetURI(parsed)}&x.pe=${address}`,
    torrentFile,
    [Symbol.asyncDispose]: resources.disposeAsync.bind(resources),
  };
}

export async function downloadFrom(address: string, torrentFile: Uint8Array) {
  const directory = await mkdtemp(join(tmpdir(), "tofu-downloader-"));
  await using resources = new AsyncDisposableStack();
  resources.defer(() => rm(directory, { force: true, recursive: true }));
  const { engine, lease } = await fixtureEngine();
  resources.use(lease);
  const output = join(directory, "download.bin");
  const started = await engine.start({
    magnet: `${toMagnetURI(await parseTorrent(torrentFile))}&x.pe=${address}`,
    output_path: output,
    torrent: torrentFile,
  });
  if (started.error) {
    throw started.error;
  }
  resources.defer(async () => {
    await engine.remove(started.data);
  });
  await waitFor(
    async () => {
      const result = await engine.snapshot(started.data);
      if (result.error) {
        throw result.error;
      }
      if (result.data.error) {
        throw result.data.error;
      }
      return result.data;
    },
    (current) => current.phase === "complete",
  );
  return await Bun.file(output).bytes();
}
