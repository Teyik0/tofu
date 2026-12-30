import { Database } from "bun:sqlite";
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import { Effect, Result, Schema } from "effect";

import { instance } from "../../../lib/instance";
import type { ClientRecord, ResumeSource } from "./resume";
import { folderClient } from "./resume";

const resumeFile = /^(?<id>[\da-f]{40})\.fastresume$/iu;
const torrentId = /^[\da-f]{40}$/iu;
const filesReadAtOnce = 32;
const privateCopies = join(instance.dataDir, "qbittorrent-import");

export const removePrivateCopies = Effect.promise(() =>
  rm(privateCopies, { force: true, recursive: true }),
);

async function privateCopy(source: string, target: string) {
  await copyFile(source, target);
  await chmod(target, 0o600);
}

const decodeRow = Schema.decodeUnknownSync(
  Schema.Struct({
    category: Schema.optional(Schema.NullOr(Schema.String)),
    has_outer_pieces_priority: Schema.optional(Schema.NullOr(Schema.Number)),
    has_seed_status: Schema.optional(Schema.NullOr(Schema.Number)),
    inactive_seeding_time_limit: Schema.optional(Schema.NullOr(Schema.Number)),
    libtorrent_resume_data: Schema.Uint8Array,
    metadata: Schema.optional(Schema.NullOr(Schema.Uint8Array)),
    name: Schema.optional(Schema.NullOr(Schema.String)),
    operating_mode: Schema.optional(Schema.NullOr(Schema.String)),
    ratio_limit: Schema.optional(Schema.NullOr(Schema.Number)),
    seeding_time_limit: Schema.optional(Schema.NullOr(Schema.Number)),
    share_limit_action: Schema.optional(Schema.NullOr(Schema.String)),
    share_limits_mode: Schema.optional(Schema.NullOr(Schema.String)),
    stopped: Schema.optional(Schema.NullOr(Schema.Number)),
    tags: Schema.optional(Schema.NullOr(Schema.String)),
    torrent_id: Schema.String.check(Schema.isPattern(torrentId)),
  }),
);

function rowSource(value: unknown): ResumeSource {
  const row = decodeRow(value);
  const client: ClientRecord = {
    category: row.category ?? "",
    finished: row.has_seed_status === 1,
    firstLastPriority: row.has_outer_pieces_priority === 1,
    forceStart: row.operating_mode === "Forced",
    inactiveSeedingTimeLimit: row.inactive_seeding_time_limit ?? -2,
    name: row.name ?? "",
    ratioLimit: (row.ratio_limit ?? -2000) / 1000,
    seedingTimeLimit: row.seeding_time_limit ?? -2,
    shareLimitAction: row.share_limit_action ?? "",
    shareLimitsMode: row.share_limits_mode ?? "",
    stopped: row.stopped === 1,
    tags: (row.tags ?? "").split(","),
  };
  return {
    client: () => client,
    id: row.torrent_id.toLowerCase(),
    metadata: row.metadata?.length ? row.metadata : null,
    resume: row.libtorrent_resume_data,
  };
}
const readDatabase = Effect.fn("QbittorrentImport.readDatabase")(function* (path: string) {
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const directory = yield* Effect.acquireRelease(
        Effect.tryPromise(async () => {
          await mkdir(privateCopies, { mode: 0o700, recursive: true });
          return await mkdtemp(join(privateCopies, "read-"));
        }),
        (created) => Effect.promise(() => rm(created, { force: true, recursive: true })),
      );
      const copy = join(directory, "torrents.db");
      yield* Effect.tryPromise(() => privateCopy(path, copy));
      if (yield* Effect.promise(() => Bun.file(`${path}-wal`).exists())) {
        yield* Effect.tryPromise(() => privateCopy(`${path}-wal`, `${copy}-wal`));
      }
      const db = yield* Effect.acquireRelease(
        Effect.try(() => new Database(copy)),
        (opened) => Effect.sync(() => opened.close()),
      );
      const rows = yield* Effect.try(() =>
        db.query("SELECT * FROM torrents ORDER BY queue_position").all(),
      );
      return rows.map((row) => Effect.runSync(Effect.result(Effect.try(() => rowSource(row)))));
    }),
  );
});

async function optionalBytes(path: string) {
  const file = Bun.file(path);
  return (await file.exists()) ? await file.bytes() : null;
}

const readFolder = Effect.fn("QbittorrentImport.readFolder")(function* (
  folder: string,
  names: string[],
) {
  const queue = yield* Effect.tryPromise(() => optionalBytes(join(folder, "queue")));
  const lines = Buffer.from(queue ?? [])
    .toString("latin1")
    .split("\n")
    .map((line) => line.trim().toLowerCase());
  const positions = new Map(lines.map((id, position) => [id, position]));
  const found = names
    .flatMap((name) => {
      const id = resumeFile.exec(name)?.groups?.id;
      return id ? [{ id: id.toLowerCase(), stem: id }] : [];
    })
    .sort(
      (first, second) =>
        (positions.get(first.id) ?? lines.length) - (positions.get(second.id) ?? lines.length) ||
        first.id.localeCompare(second.id),
    );
  return yield* Effect.forEach(
    found,
    ({ id, stem }) =>
      Effect.result(
        Effect.tryPromise(async (): Promise<ResumeSource> => {
          const [resume, metadata] = await Promise.all([
            Bun.file(join(folder, `${stem}.fastresume`)).bytes(),
            optionalBytes(join(folder, `${stem}.torrent`)),
          ]);
          return { client: folderClient, id, metadata, resume };
        }),
      ),
    { concurrency: filesReadAtOnce },
  );
});
function usualFolders() {
  const home = homedir();
  if (process.platform === "win32") {
    return [join(process.env.LOCALAPPDATA ?? join(home, "AppData/Local"), "qBittorrent")];
  }
  if (process.platform === "darwin") {
    return [join(home, "Library/Application Support/qBittorrent")];
  }
  return [
    join(process.env.XDG_DATA_HOME ?? join(home, ".local/share"), "qBittorrent"),
    join(home, ".local/share/data/qBittorrent"),
    join(home, ".var/app/org.qbittorrent.qBittorrent/data/qBittorrent"),
  ];
}

const nestedFolders = ["", "data", "qBittorrent", "qBittorrent/data"];

async function listed(folder: string) {
  const names = await Effect.runPromise(Effect.result(Effect.tryPromise(() => readdir(folder))));
  return Result.isSuccess(names) ? names.success : [];
}
export const readStorage = Effect.fn("QbittorrentImport.readStorage")(function* (
  chosen: string | undefined,
) {
  const roots = chosen === undefined ? usualFolders() : [chosen];
  for (const folder of roots.flatMap((root) => nestedFolders.map((nested) => join(root, nested)))) {
    const names = yield* Effect.promise(() => listed(folder));
    if (names.includes("torrents.db")) {
      const sources = yield* readDatabase(join(folder, "torrents.db"));
      return { folder, sources, storage: "database" as const };
    }
    for (const backup of [folder, join(folder, "BT_backup")]) {
      const files = backup === folder ? names : yield* Effect.promise(() => listed(backup));
      if (files.some((name) => resumeFile.test(name))) {
        const sources = yield* readFolder(backup, files);
        return { folder: backup, sources, storage: "folder" as const };
      }
    }
  }
  return null;
});
