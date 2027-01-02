import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { fixtureEngine } from "./peer";

export async function torrentFiles(names: string[], size = 32_768) {
  const directory = await mkdtemp(join(tmpdir(), "tofu-torrents-"));
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rm(directory, { force: true, recursive: true }));
  const { engine, lease } = await fixtureEngine();
  cleanup.use(lease);
  const torrents: { bytes: Uint8Array; file: File; id: string; name: string }[] = [];
  for (const [index, name] of names.entries()) {
    const bytes = new Uint8Array(randomBytes(size));
    const path = join(directory, String(index), name);
    // biome-ignore lint/performance/noAwaitInLoops: The fixture engine creates one torrent at a time.
    await mkdir(join(directory, String(index)), { recursive: true });
    await Bun.write(path, bytes);
    const created = await engine.create_torrent({ path, piece_length_bytes: 16_384 });
    if (created.error) {
      throw created.error;
    }
    const { infoHash } = await parseTorrent(created.data);
    torrents.push({
      bytes,
      file: new File([new Uint8Array(created.data)], `${name}.torrent`),
      id: infoHash,
      name,
    });
  }
  return torrents;
}

export async function torrentFile(name: string) {
  const [torrent] = await torrentFiles([name]);
  if (!torrent) {
    throw new Error("The fixture engine created no torrent");
  }
  return torrent;
}
