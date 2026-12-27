import { Database } from "bun:sqlite";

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
  db.query(
    `UPDATE operation_receipts SET result = json_set(result,
      '$.root.dev', json_extract(result, '$.root.dev') + 1, '$.files[0].mtimeMs', ?)
      WHERE kind = 'retained-storage' AND target = ?`,
  ).run(mtimeMs, id);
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
