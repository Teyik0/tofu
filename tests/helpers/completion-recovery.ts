import { Database } from "bun:sqlite";
import { copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import type { TorrentDetail } from "../../src/api/modules/torrents/helpers/types";

export async function interruptedCompletionMove(
  directory: string,
  id: string,
  { committed, copied }: { committed: boolean; copied?: "published" | "reserved" },
) {
  using database = new Database(join(directory, "state", "tofu.sqlite"));
  const row = database
    .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
    .get(id);
  if (!row) {
    throw new Error("The move fixture requires a persisted torrent");
  }
  const stored = JSON.parse(row.value) as {
    detail: TorrentDetail;
    finalRoot: unknown;
    storageFiles: unknown[];
    storageRoot: unknown;
  };
  const { finalPath, files, savePath } = stored.detail;
  const [file] = files;
  if (!(finalPath && file)) {
    throw new Error("The move fixture requires a finished torrent in the incomplete folder");
  }
  const source = join(savePath, file.path);
  const target = join(finalPath, file.path);
  await mkdir(finalPath, { recursive: true });
  const staging = await mkdtemp(join(finalPath, ".tofu-move-"));
  const moved = await Promise.all(
    (await readdir(savePath)).map(async (name) => {
      const paths = {
        source: join(savePath, name),
        staged: join(staging, name),
        target: join(finalPath, name),
      };
      const { dev: device, ino: inode, mtimeMs, size } = await lstat(paths.source);
      const journaled = { ...paths, dev: device, ino: inode, mtimeMs, size };
      if (!copied) {
        await link(paths.source, paths.staged);
        await link(paths.staged, paths.target);
        return journaled;
      }
      if (copied === "published") {
        await copyFile(paths.source, paths.target);
      } else {
        await copyFile(paths.source, paths.staged);
        await Bun.write(paths.target, "");
      }
      return { ...journaled, sha256: Bun.SHA256.hash(await readFile(paths.source), "hex") };
    }),
  );
  const { birthtimeMs, dev, ino } = await stat(finalPath);
  const identity = { birthtimeMs, dev, ino };
  const receipt = {
    committed,
    directories: [savePath],
    files: moved,
    roots: [{ identity, path: finalPath }],
    staging,
  };
  database.transaction(() => {
    if (committed) {
      Object.assign(stored.detail, { finalPath: null, moveError: null, savePath: finalPath });
      Object.assign(stored, { finalRoot: null, storageFiles: [], storageRoot: identity });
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

export function pendingMoves(directory: string) {
  using database = new Database(join(directory, "state", "tofu.sqlite"), { readonly: true });
  return database
    .query("SELECT id FROM operation_receipts WHERE kind = 'move' AND status = 'pending'")
    .all();
}
