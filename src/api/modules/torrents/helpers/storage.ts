import { constants, existsSync } from "node:fs";
import { access, lstat, open, realpath, statfs, utimes } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Result } from "effect";
import { HTTPError } from "elysia";

import { logOperation } from "../../../lib/logger.plugin";
import {
  exactStat,
  fileIdentity,
  sameIdentity,
  sameNumber,
  withCurrentNumber,
} from "./file-identity";
import type { ExactStats, FileIdentity } from "./file-identity";
import type { NativeTorrent as Torrent } from "./native";
import type { FileStats, TorrentDetail, TorrentStorageIssue } from "./types";

export interface StorageIdentity extends FileIdentity {
  /** Creation time of the root folder; distinguishes another volume that reuses its inode. */
  birthtimeMs?: number;
  canonicalPath?: string;
}

export interface StoredFileIdentity extends StorageIdentity {
  complete: boolean;
  mtimeMs: number;
  path: string;
  size: number;
  verified?: boolean;
}

export function storageFileChanged(
  file: FileStats,
  stored: ExactStats,
  before: StoredFileIdentity | undefined,
) {
  return (
    !stored.isFile() ||
    stored.size < (file.downloaded ?? 0) ||
    (file.progress === 1 && stored.size !== file.length) ||
    (before !== undefined &&
      (!sameIdentity(before, stored) ||
        stored.size < before.size ||
        (before.complete && before.mtimeMs !== stored.mtimeMs)))
  );
}

const lateDateMs = 600_000;
const refusedCodes = new Set<unknown>(["EACCES", "EPERM"]);

async function untouchedFile(path: string) {
  const stats = await Effect.runPromise(Effect.result(Effect.tryPromise(() => lstat(path))));
  if (Result.isFailure(stats)) {
    return false;
  }
  const { birthtimeMs, ctimeMs, mtimeMs } = stats.success;
  return Date.now() - Math.max(birthtimeMs, ctimeMs, mtimeMs) > lateDateMs;
}

export async function flushedFile(path: string) {
  const opened = (flags: "r" | "r+") =>
    Effect.tryPromise(async () => ({ file: await open(path, flags), readOnly: flags === "r" }));
  const flushed = await Effect.runPromise(
    Effect.result(
      Effect.acquireUseRelease(
        opened("r+").pipe(Effect.catch(() => opened("r"))),
        ({ file, readOnly }) =>
          Effect.tryPromise({
            catch: (cause) => cause as NodeJS.ErrnoException,
            try: () => file.sync(),
          }).pipe(
            Effect.as("flushed" as const),
            Effect.catchIf(
              ({ code }) => readOnly && refusedCodes.has(code),
              () => Effect.succeed("refused" as const),
            ),
          ),
        ({ file }) => Effect.promise(() => file.close()),
      ),
    ),
  );
  return (
    Result.isSuccess(flushed) && (flushed.success === "flushed" || (await untouchedFile(path)))
  );
}

export async function reopenedDate(path: string) {
  const stats = await Effect.runPromise(
    Effect.result(
      Effect.acquireUseRelease(
        Effect.tryPromise(() => open(path, "r")),
        (file) => Effect.tryPromise(() => file.stat()),
        (file) => Effect.promise(() => file.close()),
      ),
    ),
  );
  return Result.isSuccess(stats) ? stats.success.mtimeMs : null;
}

const fatDateStep = 10;

export const fatDates = ({ birthtimeMs, mtimeMs }: ExactStats) =>
  birthtimeMs % fatDateStep === 0 && mtimeMs % fatDateStep === 0;

export async function settleDate(path: string, stored: ExactStats) {
  if (process.platform === "darwin" && fatDates(stored)) {
    const { atime, mtime } = stored;
    await Effect.runPromise(Effect.ignore(Effect.tryPromise(() => utimes(path, atime, mtime))));
  }
}

export const datedRecently = ({ mtimeMs }: ExactStats) =>
  Math.abs(Date.now() - mtimeMs) < lateDateMs;

export const datedLate = (
  recorded: Pick<StoredFileIdentity, "mtimeMs">,
  stored: Pick<StoredFileIdentity, "mtimeMs">,
) =>
  recorded.mtimeMs !== stored.mtimeMs && Math.abs(stored.mtimeMs - recorded.mtimeMs) < lateDateMs;

const smbVolumes = new Set([0xff_53_4d_42n, 0xfe_53_4d_42n]);

export async function onNetworkShare(path: string) {
  const volume = await Effect.runPromise(
    Effect.result(Effect.tryPromise(() => statfs(path, { bigint: true }))),
  );
  return Result.isSuccess(volume) && smbVolumes.has(volume.success.type);
}

export function verifiedFileBytes(torrent: Torrent, file: Torrent["files"][number]) {
  let verified = 0;
  const end = file.offset + file.length;
  for (
    let index = Math.floor(file.offset / torrent.pieceLength);
    index < Math.ceil(end / torrent.pieceLength);
    index += 1
  ) {
    if (torrent.pieces[index] === null) {
      verified +=
        Math.min(end, (index + 1) * torrent.pieceLength) -
        Math.max(file.offset, index * torrent.pieceLength);
    }
  }
  return verified;
}

const storageErrorCode = /\b(?:EACCES|EPERM|ENOSPC|EDQUOT|ENOENT|ENODEV|EIO|EROFS)\b/u;

export function storageFailure(
  cause: unknown,
  paths: string[],
  context?: {
    dataDir: string;
    torrentId?: string;
    savePath: string;
    expected?: StorageIdentity | null;
  },
): TorrentStorageIssue {
  if (context) {
    const { dataDir, ...fields } = context;
    logOperation("error", {
      component: "storage",
      context: { ...fields, paths },
      dataDir,
      error: cause,
      operation: "access",
    });
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  const code =
    cause instanceof Error && !(cause instanceof HTTPError) && "code" in cause
      ? String(cause.code)
      : message.match(storageErrorCode)?.[0];
  let kind: TorrentStorageIssue["kind"] = "io-error";
  let description = "Unable to access the torrent storage. Check the destination and retry.";
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
    kind = "permission-denied";
    description = "Permission denied or read-only torrent storage. Restore access and retry.";
  } else if (code === "ENOSPC" || code === "EDQUOT") {
    kind = "no-space";
    description = "Not enough space in the torrent destination. Free space and retry.";
  } else if (code === "ENOENT" || code === "ENODEV" || code === "EIO") {
    kind = "storage-unavailable";
    description =
      "The torrent destination is unavailable. Reconnect the original storage or locate the files.";
  } else if (cause instanceof HTTPError) {
    kind = "invalid-path";
    description = message;
  }
  return { detectedAt: Date.now(), kind, message: description, paths };
}

export function damagedIssue(
  { savePath }: TorrentDetail,
  damaged: TorrentDetail["files"],
): TorrentStorageIssue {
  const missing = damaged.some(({ path }) => !existsSync(join(savePath, path)));
  return {
    detectedAt: Date.now(),
    kind: missing ? "missing-files" : "modified-files",
    message: missing
      ? "Downloaded files are missing or modified. Restore them or repair the download."
      : "Previously downloaded pieces are missing or invalid. Repair the download to continue.",
    paths: damaged.map((file) => file.path),
  };
}

export function engineCode(failure: unknown) {
  const cause = failure instanceof Error ? failure.cause : null;
  return typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null;
}

export function filesInUseMessage(folder: string) {
  return `Another program or torrent is using the files of this torrent in ${folder}. Close that program or pause that torrent, then try again.`;
}

export async function storageRoot(path: string, expected: StorageIdentity | null) {
  const root = await exactStat(path);
  // An OS update can renumber the volume while the folder is untouched: the same inode created at
  // the same time at the same real path is the same storage, so a device change alone is not a
  // replacement. Volume roots share inode numbers, so another volume mounted there differs only
  // by its creation time (identities recorded before it was stored accept the inode match).
  const renumbered =
    expected !== null &&
    sameNumber(root, withCurrentNumber(expected, root, path)) &&
    (expected.birthtimeMs === undefined || expected.birthtimeMs === root.birthtimeMs) &&
    expected.canonicalPath !== undefined &&
    expected.canonicalPath === (await realpath(path));
  if (!root.isDirectory() || (expected !== null && !(sameIdentity(root, expected) || renumbered))) {
    throw Object.assign(new Error("The original torrent destination is unavailable"), {
      code: "ENODEV",
      expected,
      observed: { ...fileIdentity(root), directory: root.isDirectory() },
      path,
    });
  }
  // biome-ignore lint/suspicious/noBitwiseOperators: filesystem access modes are bit flags.
  await access(path, constants.R_OK | constants.X_OK);
  return {
    birthtimeMs: root.birthtimeMs,
    canonicalPath: await realpath(path),
    ...fileIdentity(root),
  } satisfies StorageIdentity;
}
