import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { fixtureEngine } from "./peer";

export async function reuseTorrent(
  directory: string,
  files: { path: string; bytes: Uint8Array }[],
  name = "Other release",
) {
  const root = join(directory, crypto.randomUUID(), name);
  await mkdir(root, { recursive: true });
  await Promise.all(
    files.map(async (file) => {
      const path = join(root, file.path);
      await mkdir(join(path, ".."), { recursive: true });
      await Bun.write(path, file.bytes);
    }),
  );
  const { engine, lease } = await fixtureEngine();
  await using _lease = lease;
  const created = await engine.create_torrent({
    created_by: "Tofu integration fixture",
    path: root,
    piece_length_bytes: 16_384,
  });
  if (created.error) {
    throw created.error;
  }
  const metadata = created.data;
  const parsed = await parseTorrent(metadata);
  return {
    id: parsed.infoHash,
    metadata,
    parsed,
    torrent: Buffer.from(metadata).toString("base64"),
  };
}
