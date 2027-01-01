import { Database } from "bun:sqlite";
import { lstat, open, utimes } from "node:fs/promises";

import type {
  StorageIdentity,
  StoredFileIdentity,
} from "../../src/api/modules/torrents/helpers/storage";
import { openDatabase } from "./database";
import { waitFor } from "./poll";

export function changeStorageDevice(databasePath: string, id: string) {
  using db = new Database(databasePath);
  db.query(
    `UPDATE torrents SET value = json_set(value,
      '$.storageRoot.dev', json_extract(value, '$.storageRoot.dev') + 1)
      WHERE id = ?`,
  ).run(id);
}

export function storageDevice(databasePath: string, id: string) {
  using db = new Database(databasePath, { readonly: true });
  return db
    .query("SELECT json_extract(value, '$.storageRoot.dev') AS dev FROM torrents WHERE id = ?")
    .get(id);
}

export function recordError(databasePath: string, id: string, message: string) {
  using db = new Database(databasePath);
  db.query("UPDATE torrents SET value = json_set(value, '$.detail.error', ?) WHERE id = ?").run(
    message,
    id,
  );
}

export function changeRetainedDevice(databasePath: string, id: string, mtimeMs: number) {
  using db = new Database(databasePath);
  const row = db
    .query<{ id: string; result: string }, [string]>(
      "SELECT id, result FROM operation_receipts WHERE kind = 'retained-storage' AND target = ?",
    )
    .get(id);
  if (!row) {
    throw new Error("The retained storage of this torrent is not recorded");
  }
  const { files, root } = JSON.parse(row.result) as {
    files: StoredFileIdentity[];
    root: StorageIdentity;
  };
  const result = {
    files: files.map((file) => ({ ...file, mtimeMs })),
    root: { ...root, dev: root.dev + 1 },
  };
  db.query("UPDATE operation_receipts SET result = ? WHERE id = ?").run(
    JSON.stringify(result),
    row.id,
  );
}

export function changeBlockedStorageDevice(databasePath: string, id: string) {
  changeStorageDevice(databasePath, id);
  using db = new Database(databasePath);
  const message = "Not enough space in the torrent destination. Free space and retry.";
  // Keep the unrelated failure so startup cannot automatically recover this torrent.
  db.query(
    `UPDATE torrents SET value = json_set(value,
      '$.detail.storageIssue', json(?), '$.detail.error', ?)
      WHERE id = ?`,
  ).run(
    JSON.stringify({ detectedAt: Date.now(), kind: "no-space", message, paths: [] }),
    message,
    id,
  );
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

export async function damageFilesSilently(
  directory: string,
  id: string,
  damages: { path: string; position: number; record: string }[],
  shiftMs = 0,
) {
  const records = JSON.parse(ownedFiles(directory, id)?.files ?? "[]") as StoredFileIdentity[];
  await Promise.all(
    damages.map(async ({ path, position, record }) => {
      const stored = records.find((file) => file.path === record);
      if (!stored) {
        throw new Error(`No recorded date for ${record}`);
      }
      await damageFile(path, position);
      const seconds = Math.ceil((stored.mtimeMs - shiftMs) / 1000);
      await utimes(path, seconds, seconds);
      const { mtimeMs } = await lstat(path);
      if (mtimeMs !== seconds * 1000) {
        throw new Error(`${record} is dated ${mtimeMs} instead of ${seconds * 1000}`);
      }
      stored.mtimeMs = mtimeMs + shiftMs;
    }),
  );
  using db = openDatabase(directory);
  db.query(
    "UPDATE torrents SET value = json_set(value, '$.storageFiles', json(?)) WHERE id = ?",
  ).run(JSON.stringify(records), id);
}

export function forgetPlacement(directory: string, id: string) {
  using db = openDatabase(directory);
  db.query("UPDATE torrents SET value = json_remove(value, '$.placed') WHERE id = ?").run(id);
}

export function savedPlacement(directory: string, id: string) {
  using db = openDatabase(directory);
  const row = db
    .query<{ placed: string | null }, [string]>(
      "SELECT json_extract(value, '$.placed') AS placed FROM torrents WHERE id = ?",
    )
    .get(id);
  return JSON.parse(row?.placed ?? "null") as boolean[] | null;
}

export async function settledRecords(directory: string, id: string) {
  await waitFor(
    () => JSON.parse(ownedFiles(directory, id)?.files ?? "[]") as { verified?: boolean }[],
    (files) => files.length > 0 && files.every(({ verified }) => verified !== undefined),
    30_000,
  );
}
