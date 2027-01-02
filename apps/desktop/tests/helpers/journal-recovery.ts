import type { Database } from "bun:sqlite";
import { copyFile, link, lstat, mkdir, mkdtemp, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { TorrentDetail } from "../../src/api/modules/torrents/helpers/types";
import type { DetachJournal } from "../../src/api/modules/torrents/model";
import { openDatabase } from "./database";

export function journalStatuses(directory: string) {
  using database = openDatabase(directory);
  return database
    .query<{ status: string }, []>(
      "SELECT status FROM operation_receipts WHERE kind IN ('move', 'detach', 'reuse') ORDER BY createdAt",
    )
    .all()
    .map((receipt) => receipt.status);
}

function storedTorrent(database: Database, id: string) {
  const row = database
    .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
    .get(id);
  const stored = JSON.parse(row?.value ?? "null") as {
    detail: TorrentDetail;
    storageFiles: unknown[];
    storageRoot: unknown;
  };
  const [file] = stored.detail.files;
  if (!file) {
    throw new Error("The recovery fixture requires a downloaded file");
  }
  return { file, stored };
}

function commitJournal(
  database: Database,
  receipt: { kind: "detach" | "move"; result: object; target: string },
  torrents: { id: string; stored: ReturnType<typeof storedTorrent>["stored"] }[],
  savePath: string,
) {
  database.transaction(() => {
    for (const { id, stored } of torrents) {
      stored.detail.savePath = savePath;
      stored.storageFiles = [];
      stored.storageRoot = null;
      database.query("UPDATE torrents SET value = ? WHERE id = ?").run(JSON.stringify(stored), id);
    }
    database
      .query(
        "INSERT INTO operation_receipts (id, createdAt, kind, target, status, result) VALUES (?, ?, ?, ?, 'pending', ?)",
      )
      .run(
        `${receipt.kind}:${crypto.randomUUID()}`,
        Date.now(),
        receipt.kind,
        receipt.target,
        JSON.stringify(receipt.result),
      );
  })();
}

export function receiptUpdates(directory: string, allowed: boolean, status = "%") {
  using database = openDatabase(directory);
  database.run(
    allowed
      ? "DROP TRIGGER refuse_receipts"
      : `CREATE TRIGGER refuse_receipts BEFORE UPDATE ON operation_receipts WHEN NEW.status LIKE '${status}' BEGIN SELECT RAISE(ABORT, 'refused by the test'); END`,
  );
}

export function renumberVolume(directory: string) {
  using database = openDatabase(directory);
  database.run(
    `UPDATE operation_receipts SET result = json_set(result, '$.files[0].dev', -1,
      '$.files[0].source.dev', -1, '$.files[0].copy.dev', -1) WHERE status = 'pending'`,
  );
}

export function forgetMoveFolders(directory: string) {
  using database = openDatabase(directory);
  database.run(
    "UPDATE operation_receipts SET result = json_remove(result, '$.roots') WHERE status = 'pending'",
  );
}

export function forgetFolder(directory: string, id: string) {
  using database = openDatabase(directory);
  database.run("UPDATE torrents SET value = json_set(value, '$.storageRoot', null) WHERE id = ?", [
    id,
  ]);
}

export function markShared(directory: string) {
  using database = openDatabase(directory);
  database.run("UPDATE torrents SET value = json_set(value, '$.readOnly', json('true'))");
}

export async function interruptedMove(directory: string, ids: string[], committed = true) {
  using database = openDatabase(directory);
  const savePath = join(directory, "moved");
  await mkdir(savePath, { recursive: true });
  const staging = await mkdtemp(join(savePath, ".tofu-move-"));
  const moved = await Promise.all(
    ids.map(async (id, index) => {
      const { file, stored } = storedTorrent(database, id);
      const source = join(stored.detail.savePath, file.path);
      const staged = join(staging, String(index));
      const target = join(savePath, file.path);
      await copyFile(source, staged);
      await link(staged, target);
      const { dev, ino, mtimeMs, size } = await lstat(source);
      return { file: { dev, ino, mtimeMs, size, source, staged, target }, id, stored };
    }),
  );
  const files = moved.map(({ file }) => file);
  commitJournal(
    database,
    { kind: "move", result: { committed, files, staging }, target: "default" },
    committed ? moved : [],
    savePath,
  );
  return files;
}

export async function interruptedDetach(
  directory: string,
  id: string,
  { committed = true, extra = [] }: { committed?: boolean; extra?: string[] } = {},
) {
  using database = openDatabase(directory);
  const { file, stored } = storedTorrent(database, id);
  const previousRoot = stored.detail.savePath;
  const root = await mkdtemp(join(previousRoot, ".tofu-private-"));
  const source = join(previousRoot, file.path);
  const target = join(root, file.path);
  const files = await Promise.all(
    [file.path, ...extra].map(async (path) => {
      const [original, copy] = [join(previousRoot, path), join(root, path)];
      await mkdir(dirname(copy), { recursive: true });
      await copyFile(original, copy);
      const [copied, { dev, ino, mtimeMs, size }] = await Promise.all([
        lstat(copy),
        lstat(original),
      ]);
      return {
        copy: { dev: copied.dev, ino: copied.ino },
        path,
        source: { dev, ino, mtimeMs, size },
      };
    }),
  );
  const [privateFolder, sharedFolder] = await Promise.all([lstat(root), stat(previousRoot)]);
  const result: DetachJournal = {
    committed,
    files,
    previousRoot,
    previousRootIdentity: {
      canonicalPath: await realpath(previousRoot),
      dev: sharedFolder.dev,
      ino: sharedFolder.ino,
    },
    root,
    rootIdentity: { dev: privateFolder.dev, ino: privateFolder.ino },
  };
  commitJournal(
    database,
    { kind: "detach", result, target: id },
    committed ? [{ id, stored }] : [],
    root,
  );
  return { source, target };
}
