import { Database } from "bun:sqlite";
import { open, utimes } from "node:fs/promises";

import type { StoredFileIdentity } from "../../src/api/modules/torrents/helpers/storage";
import { openDatabase } from "./database";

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
