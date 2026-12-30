import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { TorrentVersion } from "@zigtorrent/sdk";

import { fixtureEngine } from "./peer";
import { waitFor } from "./poll";

const { default: bencode } = await import(Bun.resolveSync("bencode", import.meta.dir));

export function layersOf(torrent: Buffer) {
  return torrent.subarray(torrent.indexOf("12:piece layers"));
}

export function infoOf(torrent: Buffer) {
  return torrent.subarray(torrent.indexOf("4:info") + 6, torrent.indexOf("12:piece layers"));
}

function singleFile(torrent: Buffer) {
  const raw = infoOf(torrent);
  const { "file tree": _, files, ...info } = bencode.decode(raw);
  const [file] = files;
  const rest = bencode.encode({ ...info, length: file.length, name: file.path[0] });
  return Buffer.concat([
    Buffer.from("d4:infod"),
    raw.subarray(raw.indexOf("9:file tree"), raw.indexOf("5:files")),
    rest.subarray(1),
    layersOf(torrent),
  ]);
}

export async function versionedPeer(
  version: TorrentVersion,
  sizes: Record<string, number>,
  options: { single?: boolean } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "tofu-hybrid-"));
  await using startup = new AsyncDisposableStack();
  startup.defer(() => rm(directory, { force: true, recursive: true }));
  const files = Object.entries(sizes).map(([path, size]) => ({
    bytes: new Uint8Array(randomBytes(size)),
    path,
  }));
  const folder = join(directory, "Shared");
  for (const { bytes, path } of files) {
    // biome-ignore lint/performance/noAwaitInLoops: Each file waits for its own folder.
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await Bun.write(join(folder, path), bytes);
  }
  const { engine, lease } = await fixtureEngine();
  startup.use(lease);
  const created = await engine.create_torrent({
    created_by: "Tofu integration fixture",
    path: folder,
    piece_length_bytes: 16_384,
    version,
  });
  if (created.error) {
    throw created.error;
  }
  const torrentFile = options.single
    ? singleFile(Buffer.from(created.data))
    : Buffer.from(created.data);
  const seed = await engine.start_seed({
    listen_address: "127.0.0.1:0",
    source_path: folder,
    torrent: new Uint8Array(torrentFile),
  });
  if (seed.error) {
    throw seed.error;
  }
  startup.defer(async () => {
    await engine.remove(seed.data);
  });
  const snapshot = await waitFor(
    async () => {
      const result = await engine.snapshot(seed.data);
      if (result.error ?? result.data.error) {
        throw result.error ?? result.data.error;
      }
      return result.data;
    },
    (current) => current.listening && current.phase === "seeding",
  );
  const info = infoOf(torrentFile);
  const id = new Bun.CryptoHasher("sha1").update(info).digest("hex");
  const idV2 = new Bun.CryptoHasher("sha256").update(info).digest("hex");
  const address = `127.0.0.1:${snapshot.bound_address?.split(":").pop()}`;
  const resources = startup.move();
  return {
    address,
    file: new File([new Uint8Array(torrentFile)], "shared.torrent"),
    files: files.map((file) => ({
      ...file,
      path: options.single ? file.path : `Shared/${file.path}`,
    })),
    id,
    idV2,
    magnet: `magnet:?xt=urn:btih:${id}&xt=urn:btmh:1220${idV2}&x.pe=${address}`,
    torrentFile,
    [Symbol.asyncDispose]: resources.disposeAsync.bind(resources),
  };
}

export function paddedV1(hybridFile: Buffer) {
  const {
    "file tree": _tree,
    "meta version": _version,
    ...info
  } = bencode.decode(infoOf(hybridFile));
  const encoded = Buffer.from(bencode.encode(info));
  return {
    id: createHash("sha1").update(encoded).digest("hex"),
    torrentFile: Buffer.concat([Buffer.from("d4:info"), encoded, Buffer.from("e")]),
  };
}
