import { Database } from "bun:sqlite";
import { open, utimes } from "node:fs/promises";

import type { StoredFileIdentity } from "../../src/api/modules/torrents/helpers/storage";
import { openDatabase } from "./database";
import { waitFor } from "./poll";

export function changeStorageDevice(databasePath: string, id: string) {
  using db = new Database(databasePath);
  const message = "Not enough space in the torrent destination. Free space and retry.";
  // Keep the unrelated failure so startup cannot automatically recover this torrent.
  db.query(
    `UPDATE torrents SET value = json_set(value,
      '$.storageRoot.dev', json_extract(value, '$.storageRoot.dev') + 1,
      '$.detail.storageIssue', json(?), '$.detail.error', ?)
      WHERE id = ?`,
  ).run(
    JSON.stringify({ detectedAt: Date.now(), kind: "no-space", message, paths: [] }),
    message,
    id,
  );
}

export function verifiedRecords(directory: string, id: string) {
  using db = openDatabase(directory);
  const row = db
    .query<{ files: string }, [string]>(
      "SELECT json_extract(value, '$.storageFiles') AS files FROM torrents WHERE id = ?",
    )
    .get(id);
  const files = JSON.parse(row?.files ?? "[]") as StoredFileIdentity[];
  return files.map((file) => file.verified === true);
}

export async function settled(directory: string, id: string) {
  await waitFor(
    () =>
      Promise.resolve(JSON.parse(ownedFiles(directory, id)?.files ?? "[]") as StoredFileIdentity[]),
    (files) => files.length > 0 && files.every(({ verified }) => verified !== undefined),
    30_000,
  );
}

export function forgetVerification(directory: string, id: string) {
  using db = openDatabase(directory);
  db.query(
    "UPDATE torrents SET value = json_remove(value, '$.storageFiles[0].verified') WHERE id = ?",
  ).run(id);
}

export async function damageFile(path: string, position: number) {
  await using file = await open(path, "r+");
  const { buffer } = await file.read(Buffer.alloc(1), 0, 1, position);
  await file.write(Buffer.from([255 - (buffer[0] ?? 0)]), 0, 1, position);
  await file.sync();
}

export async function damageSilently(
  directory: string,
  id: string,
  damage: { path: string; position: number },
) {
  await damageFile(damage.path, damage.position);
  const seconds = Math.floor(Date.now() / 1000);
  await utimes(damage.path, seconds, seconds);
  using db = openDatabase(directory);
  db.query(
    "UPDATE torrents SET value = json_set(value, '$.storageFiles[0].mtimeMs', ?) WHERE id = ?",
  ).run(seconds * 1000, id);
}

export function failHybrid(directory: string, id: string) {
  using db = openDatabase(directory);
  const { files } =
    db
      .query<{ files: string }, [string]>(
        "SELECT json_extract(value, '$.detail.files') AS files FROM torrents WHERE id = ?",
      )
      .get(id) ?? {};
  const [first, ...others]: Record<string, unknown>[] = JSON.parse(files ?? "[]");
  const padding = { ...first, length: 9152, name: "9152", path: "Shared/.pad/9152" };
  db.query(
    "UPDATE torrents SET value = json_set(value, '$.detail.error', ?, '$.detail.files', json(?)) WHERE id = ?",
  ).run(
    "The torrent engine could not start this torrent: MissingPieceLayers",
    JSON.stringify([first, padding, ...others].map((file, index) => ({ ...file, index }))),
    id,
  );
}

export function storedMetadata(directory: string, id: string) {
  using db = openDatabase(directory);
  const row = db
    .query<{ metadata: string }, [string]>("SELECT metadata FROM torrents WHERE id = ?")
    .get(id);
  return Buffer.from(row?.metadata ?? "", "base64");
}

export function storeMetadata(directory: string, id: string, metadata: Buffer) {
  using db = openDatabase(directory);
  db.query("UPDATE torrents SET metadata = ? WHERE id = ?").run(metadata.toString("base64"), id);
}

export function forgetPeers(directory: string, id: string) {
  using db = openDatabase(directory);
  db.query("UPDATE torrents SET value = json_set(value, '$.source', ?) WHERE id = ?").run(
    `magnet:?xt=urn:btih:${id}`,
    id,
  );
}

export function ownedFiles(directory: string, id: string) {
  using db = openDatabase(directory);
  return db
    .query<{ claimed: number; files: string; root: string }, [string]>(
      "SELECT json_extract(value, '$.storageClaimed') AS claimed, json_extract(value, '$.storageFiles') AS files, json_extract(value, '$.storageRoot') AS root FROM torrents WHERE id = ?",
    )
    .get(id);
}
