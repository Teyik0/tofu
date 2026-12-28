import { Database } from "bun:sqlite";
import { join } from "node:path";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import type { TorrentDetail } from "../../src/api/modules/torrents/helpers/types";

interface TorrentRow {
  id: string;
  metadata: string | null;
  value: string;
}

const databaseOf = (directory: string) => new Database(join(directory, "state", "tofu.sqlite"));

const refusal = (path: string) =>
  `The file ${path} is already used by another torrent. Choose another folder.`;

export function storedTorrent(directory: string, id: string) {
  using database = databaseOf(directory);
  const row = database
    .query<TorrentRow, [string]>("SELECT id, metadata, value FROM torrents WHERE id = ?")
    .get(id);
  if (!row) {
    throw new Error("The double claim fixture requires a persisted torrent");
  }
  return row;
}

export function addAgainAsVersion060(
  directory: string,
  removed: TorrentRow,
  ownerId: string,
  refused: "neither" | "owner" | "added again",
  changed?: Partial<TorrentDetail>,
) {
  const added = JSON.parse(removed.value) as StoredEntry;
  const owner = JSON.parse(storedTorrent(directory, ownerId).value) as StoredEntry;
  const path = owner.detail.files[0]?.path ?? "";
  Object.assign(added, { paused: true, storageClaimed: refused !== "added again" });
  Object.assign(added.detail, {
    addedAt: Date.now(),
    completedAt: null,
    downloaded: 0,
    error: refused === "added again" ? refusal(path) : null,
    files: added.detail.files.map((file) => ({ ...file, downloaded: 0, progress: 0 })),
    pieceMap: [],
    pieces: 0,
    progress: 0,
    queuePosition: owner.detail.queuePosition + 1,
    verifiedPieces: 0,
    ...changed,
  });
  if (refused === "owner") {
    owner.storageClaimed = false;
    owner.detail.error = refusal(path);
  }
  using database = databaseOf(directory);
  database.transaction(() => {
    database
      .query("INSERT INTO torrents (id, metadata, value) VALUES (?, ?, ?)")
      .run(removed.id, removed.metadata, JSON.stringify(added));
    database
      .query("UPDATE torrents SET value = ? WHERE id = ?")
      .run(JSON.stringify(owner), ownerId);
  })();
}

export function changeStored(directory: string, id: string, change: (entry: StoredEntry) => void) {
  const entry = JSON.parse(storedTorrent(directory, id).value) as StoredEntry;
  change(entry);
  using database = databaseOf(directory);
  database.query("UPDATE torrents SET value = ? WHERE id = ?").run(JSON.stringify(entry), id);
}

export function torrentUpdates(directory: string, allowed: boolean) {
  using database = databaseOf(directory);
  database.run(
    allowed
      ? "DROP TRIGGER refuse_torrents"
      : "CREATE TRIGGER refuse_torrents BEFORE UPDATE ON torrents BEGIN SELECT RAISE(ABORT, 'refused by the test'); END",
  );
}
