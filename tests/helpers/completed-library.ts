import { stat, truncate } from "node:fs/promises";
import { join } from "node:path";

import parseTorrent from "parse-torrent";

import type { application } from "./app";
import { success } from "./assert";
import { openDatabase } from "./database";
import { waitFor } from "./poll";

const blockLength = 16_384;

export interface CompletedFile {
  bytes: Uint8Array;
  pieceLength: number;
  size: number;
}

export function smallFile(): CompletedFile {
  const bytes = crypto.getRandomValues(new Uint8Array(blockLength));
  return { bytes, pieceLength: blockLength, size: blockLength };
}

export function largeEmptyFile(pieces: number, pieceLength = 16 * 1024 * 1024): CompletedFile {
  return { bytes: new Uint8Array(pieceLength), pieceLength, size: pieces * pieceLength };
}

function metainfo(name: string, { bytes, pieceLength, size }: CompletedFile) {
  const piece = new Bun.CryptoHasher("sha1").update(bytes).digest();
  const pieces = Array.from({ length: size / pieceLength }, () => piece);
  const info = Buffer.concat([
    Buffer.from(
      `d6:lengthi${size}e4:name${name.length}:${name}12:piece lengthi${pieceLength}e6:pieces${pieces.length * 20}:`,
    ),
    ...pieces,
    Buffer.from("e"),
  ]);
  return {
    id: new Bun.CryptoHasher("sha1").update(info).digest("hex"),
    metadata: Buffer.concat([Buffer.from("d4:info"), info, Buffer.from("e")]).toString("base64"),
    pieces: pieces.length,
  };
}

async function writeFile(path: string, { bytes, size }: CompletedFile) {
  if (size === bytes.length) {
    await Bun.write(path, bytes);
    return;
  }
  await Bun.write(path, "");
  await truncate(path, size);
}

export async function completedLibrary(
  app: Awaited<ReturnType<typeof application>>,
  files: CompletedFile[],
  options: { verified: boolean },
) {
  const { client, stop } = await app.start();
  const template = "Video-0.mkv";
  const path = join(app.downloadPath, template);
  await Bun.write(path, smallFile().bytes);
  const { torrent } = success(
    await client["torrent-creation"].post({
      comment: "",
      path,
      pieceSize: "16384",
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const { infoHash } = await parseTorrent(new Uint8Array(await torrent.arrayBuffer()));
  await waitFor(
    async () => success(await client.torrents({ id: infoHash }).get()),
    ({ status }) => status === "seeding",
  );
  await stop();

  using database = openDatabase(app.directory);
  const { value: stored } = database
    .query<{ value: string }, []>("SELECT value FROM torrents")
    .get() ?? { value: "" };
  const torrents = await Promise.all(
    files.map(async (file, index) => {
      const name = `Video-${index + 1}.mkv`;
      const target = join(app.downloadPath, name);
      await writeFile(target, file);
      const { id, metadata, pieces } = metainfo(name, file);
      const { dev, ino, mtimeMs } = await stat(target);
      const value = JSON.parse(stored.replaceAll(infoHash, id).replaceAll(template, name));
      Object.assign(value.detail, {
        downloaded: file.size,
        length: file.size,
        pieceLength: file.pieceLength,
        pieces,
        queuePosition: index + 1,
        verifiedPieces: pieces,
      });
      value.openedFiles = undefined;
      Object.assign(value.detail.files[0], { downloaded: file.size, length: file.size });
      Object.assign(value.storageFiles[0], {
        dev,
        exactIno: undefined,
        ino,
        mtimeMs,
        size: file.size,
        verified: options.verified,
      });
      return { ...file, id, metadata, name, value: JSON.stringify(value) };
    }),
  );
  const insert = database.prepare("INSERT INTO torrents (id, value, metadata) VALUES (?, ?, ?)");
  database.transaction(() => {
    for (const { id, metadata, value } of torrents) {
      insert.run(id, value, metadata);
    }
  })();
  return torrents;
}
