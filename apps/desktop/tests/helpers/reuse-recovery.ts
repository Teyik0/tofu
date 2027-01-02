import { Database } from "bun:sqlite";
import { link, mkdir, mkdtemp, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { TorrentDetail } from "../../src/api/modules/torrents/helpers/types";
import type { ReuseJournal } from "../../src/api/modules/torrents/model";

export function pendingReuseCommit(directory: string, operationId: string) {
  using database = new Database(join(directory, "state", "tofu.sqlite"));
  const receipt = database
    .query<{ target: string; result: string }, [string]>(
      "SELECT target, result FROM operation_receipts WHERE id = ?",
    )
    .get(`reuse:${operationId}`);
  if (!receipt) {
    throw new Error("The recovery fixture requires a completed association");
  }
  const torrent = database
    .query<{ value: string }, [string]>("SELECT value FROM torrents WHERE id = ?")
    .get(receipt.target);
  if (!torrent) {
    throw new Error("The recovery fixture requires its persisted torrent");
  }
  const stored = JSON.parse(torrent.value) as {
    paused: boolean;
    detail: TorrentDetail;
    storageFiles: unknown[];
  };
  stored.paused = true;
  stored.detail.completedAt = null;
  stored.detail.downloaded = 0;
  stored.detail.progress = 0;
  stored.detail.pieces = 0;
  stored.detail.verifiedPieces = 0;
  stored.detail.files = stored.detail.files.map((file) => ({
    ...file,
    downloaded: 0,
    progress: 0,
  }));
  stored.storageFiles = [];
  const journal = JSON.parse(receipt.result) as ReuseJournal;
  journal.progress.stage = "committing";
  database.transaction(() => {
    database
      .query("UPDATE torrents SET value = ? WHERE id = ?")
      .run(JSON.stringify(stored), receipt.target);
    database
      .query(
        "UPDATE operation_receipts SET status = 'pending', completedAt = NULL, result = ? WHERE id = ?",
      )
      .run(JSON.stringify(journal), `reuse:${operationId}`);
  })();
}

/** Materialize an interrupted association at the filesystem boundary, before its torrent was published. */
export async function provisionalReuse(
  directory: string,
  source: string,
  path: string,
  target: string,
) {
  const root = await mkdtemp(join(directory, "downloads", ".tofu-seed-"));
  const identity = await stat(root);
  const original = await stat(source);
  const linked = join(root, path);
  await mkdir(dirname(linked), { recursive: true });
  await link(source, linked);
  const operationId = crypto.randomUUID();
  const journal: ReuseJournal = {
    files: [
      {
        dev: original.dev,
        ino: original.ino,
        mtimeMs: original.mtimeMs,
        path,
        size: original.size,
      },
    ],
    fingerprint: "interrupted-fixture",
    paused: false,
    progress: { message: null, stage: "verifying", total: 4, verified: 1 },
    root,
    rootIdentity: { dev: identity.dev, ino: identity.ino },
  };
  using database = new Database(join(directory, "state", "tofu.sqlite"));
  database
    .query(
      "INSERT INTO operation_receipts (id, createdAt, kind, target, status, result) VALUES (?, ?, 'reuse', ?, 'pending', ?)",
    )
    .run(`reuse:${operationId}`, Date.now(), target, JSON.stringify(journal));
  return { linked, operationId, root };
}

export function markShared(directory: string, id: string) {
  using database = new Database(join(directory, "state", "tofu.sqlite"));
  database
    .query("UPDATE torrents SET value = json_set(value, '$.readOnly', json('true')) WHERE id = ?")
    .run(id);
}
