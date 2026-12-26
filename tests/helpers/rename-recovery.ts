import { Database } from "bun:sqlite";
import { link, lstat, mkdtemp } from "node:fs/promises";
import { basename, join } from "node:path";

import type { TorrentDetail } from "../../src/api/modules/torrents/helpers/types";

/** Materialize either side of the durable rename commit while the fixture server is stopped. */
export async function interruptedRename(
  directory: string,
  id: string,
  name: string,
  committed: boolean,
) {
  using database = new Database(join(directory, "state", "tofu.sqlite"));
  const row = database
    .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
    .get(id);
  if (!row) {
    throw new Error("The rename fixture requires a persisted torrent");
  }
  const stored = JSON.parse(row.value) as {
    detail: TorrentDetail;
    filePaths: Record<string, string>;
    storageFiles: unknown[];
  };
  const [file] = stored.detail.files;
  if (!file) {
    throw new Error("The rename fixture requires a downloaded file");
  }
  const source = join(stored.detail.savePath, file.path);
  const target = join(stored.detail.savePath, name);
  const staging = await mkdtemp(join(stored.detail.savePath, ".tofu-move-"));
  const staged = join(staging, "0");
  await link(source, staged);
  await link(staged, target);
  const stats = await lstat(source);
  const receipt = {
    committed,
    directories: [],
    files: [
      {
        dev: stats.dev,
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        source,
        staged,
        target,
      },
    ],
    staging,
  };
  database.transaction(() => {
    if (committed) {
      stored.filePaths[file.path] = name;
      file.path = name;
      file.name = basename(name);
      stored.storageFiles = [];
      database.query("UPDATE torrents SET value = ? WHERE id = ?").run(JSON.stringify(stored), id);
    }
    database
      .query(
        "INSERT INTO operation_receipts (id, createdAt, kind, target, status, result) VALUES (?, ?, 'move', 'default', 'pending', ?)",
      )
      .run(`move:${crypto.randomUUID()}`, Date.now(), JSON.stringify(receipt));
  })();
  return { source, target };
}
