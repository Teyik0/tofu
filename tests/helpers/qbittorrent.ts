import { Database } from "bun:sqlite";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

const { default: bencode } = await import(Bun.resolveSync("bencode", import.meta.dir));

type Fields = Record<string, unknown>;

export interface SavedTorrent {
  fields?: Fields;
  id: string;
  pieces: number;
  savePath: string;
  torrentFile: Uint8Array | null;
}

export const completedSeconds = 1_790_000_000;

function resumeData({ fields, id, pieces, savePath }: SavedTorrent) {
  return {
    active_time: 7200,
    added_time: completedSeconds - 600,
    auto_managed: 1,
    completed_time: completedSeconds,
    "file-format": "libtorrent resume file",
    "info-hash": Buffer.from(id, "hex"),
    paused: 0,
    pieces: Buffer.alloc(pieces, 1),
    save_path: savePath,
    seeding_time: 3600,
    total_downloaded: 1000,
    total_uploaded: 5000,
    ...fields,
  };
}

export async function resumeFolder(folder: string, torrents: SavedTorrent[]) {
  const backup = join(folder, "BT_backup");
  await mkdir(backup, { recursive: true });
  await Bun.write(join(backup, "queue"), torrents.map(({ id }) => `${id}\n`).join(""));
  for (const torrent of torrents) {
    const stem = join(backup, torrent.id);
    // biome-ignore lint/performance/noAwaitInLoops: The files of one torrent are written together.
    await Bun.write(`${stem}.fastresume`, bencode.encode(resumeData(torrent)));
    if (torrent.torrentFile) {
      await Bun.write(`${stem}.torrent`, torrent.torrentFile);
    }
  }
}

export async function resumeDatabase(
  folder: string,
  torrents: (SavedTorrent & { columns?: Record<string, string | number> })[],
) {
  await mkdir(folder, { recursive: true });
  const db = new Database(join(folder, "torrents.db"));
  db.run("PRAGMA journal_mode = WAL");
  db.run(
    "CREATE TABLE torrents (id INTEGER PRIMARY KEY, torrent_id BLOB NOT NULL UNIQUE, queue_position INTEGER NOT NULL DEFAULT -1, name TEXT, category TEXT, tags TEXT, ratio_limit INTEGER NOT NULL, seeding_time_limit INTEGER NOT NULL, inactive_seeding_time_limit INTEGER NOT NULL, has_outer_pieces_priority INTEGER NOT NULL, has_seed_status INTEGER NOT NULL, operating_mode TEXT NOT NULL, stopped INTEGER NOT NULL, libtorrent_resume_data BLOB NOT NULL, metadata BLOB)",
  );
  for (const [position, torrent] of torrents.entries()) {
    const row = {
      category: "",
      has_outer_pieces_priority: 0,
      has_seed_status: 1,
      inactive_seeding_time_limit: -2,
      name: "",
      operating_mode: "AutoManaged",
      queue_position: position,
      ratio_limit: -2000,
      seeding_time_limit: -2,
      stopped: 0,
      tags: "",
      torrent_id: torrent.id,
      ...torrent.columns,
    };
    const names = Object.keys(row);
    db.query(
      `INSERT INTO torrents (${names.join(", ")}, libtorrent_resume_data, metadata) VALUES (${names.map(() => "?").join(", ")}, ?, ?)`,
    ).run(
      ...Object.values(row),
      new Uint8Array(bencode.encode(resumeData(torrent))),
      torrent.torrentFile && new Uint8Array(torrent.torrentFile),
    );
  }
  return db;
}

export async function runningProgram(folder: string, name: string) {
  const path = join(folder, process.platform === "win32" ? `${name}.exe` : name);
  await copyFile(process.execPath, path);
  const child = Bun.spawn([path, "-e", "await Bun.sleep(60_000)"], {
    stderr: "ignore",
    stdout: "ignore",
  });
  return Object.assign(child, {
    async [Symbol.asyncDispose]() {
      child.kill();
      await child.exited;
    },
  });
}
