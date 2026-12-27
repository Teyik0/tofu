import { Database } from "bun:sqlite";
import { copyFile, link, lstat, mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import type { TorrentDetail } from "../../src/api/modules/torrents/helpers/types";
import type { DetachJournal } from "../../src/api/modules/torrents/model";

const databaseOf = (directory: string) => new Database(join(directory, "state", "tofu.sqlite"));

export function journalStatuses(directory: string) {
  using database = databaseOf(directory);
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

export function receiptUpdates(directory: string, allowed: boolean) {
  using database = databaseOf(directory);
  database.run(
    allowed
      ? "DROP TRIGGER refuse_receipts"
      : "CREATE TRIGGER refuse_receipts BEFORE UPDATE ON operation_receipts BEGIN SELECT RAISE(ABORT, 'refused by the test'); END",
  );
}

export async function interruptedMove(directory: string, ids: string[], committed = true) {
  using database = databaseOf(directory);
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

export async function committedDetach(directory: string, id: string) {
  using database = databaseOf(directory);
  const { file, stored } = storedTorrent(database, id);
  const previousRoot = stored.detail.savePath;
  const root = await mkdtemp(join(previousRoot, ".tofu-private-"));
  const source = join(previousRoot, file.path);
  const target = join(root, file.path);
  await copyFile(source, target);
  const [copied, original, privateFolder, sharedFolder] = await Promise.all(
    [target, source, root, previousRoot].map((path) => lstat(path)),
  );
  if (!(copied && original && privateFolder && sharedFolder)) {
    throw new Error("The recovery fixture could not read its files");
  }
  const { dev, ino, mtimeMs, size } = original;
  const result: DetachJournal = {
    committed: true,
    files: [
      {
        copy: { dev: copied.dev, ino: copied.ino },
        path: file.path,
        source: { dev, ino, mtimeMs, size },
      },
    ],
    previousRoot,
    previousRootIdentity: { dev: sharedFolder.dev, ino: sharedFolder.ino },
    root,
    rootIdentity: { dev: privateFolder.dev, ino: privateFolder.ino },
  };
  commitJournal(database, { kind: "detach", result, target: id }, [{ id, stored }], root);
  return { source, target };
}
