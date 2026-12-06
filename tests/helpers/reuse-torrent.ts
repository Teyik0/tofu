import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import { libtorrent as nativeBinding } from "./libtorrent";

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
  const metadata = await nativeBinding.createTorrent(
    JSON.stringify({
      comment: "",
      createdBy: "Tofu integration fixture",
      path: root,
      pieceLength: 16_384,
      private: false,
      trackers: [],
    }),
  );
  const parsed = await parseTorrent(metadata);
  return {
    id: parsed.infoHash,
    metadata,
    parsed,
    torrent: Buffer.from(metadata).toString("base64"),
  };
}
