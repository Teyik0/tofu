import { dlopen, FFIType } from "bun:ffi";
import type { Stats } from "node:fs";
import { createReadStream } from "node:fs";
import { link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { pipeline } from "node:stream/promises";

import { Effect, Result } from "effect";

import { missingPath } from "./storage-paths";

type FileIdentity = Pick<Stats, "dev" | "ino">;

export interface JournaledFile extends FileIdentity {
  mtimeMs: number;
  published?: { ino: number; mtimeMs: number };
  resumedBy?: string;
  sha256?: string;
  size: number;
  source: string;
  staged: string;
  target: string;
}

export interface Unsettled {
  paths: string[];
  reason: string;
}

export const interruptedFileReasons = {
  changedOriginal:
    "The old copy listed below changed after Tofu made a new one, and this torrent no longer uses it. Move it to another folder, then retry.",
  damagedCopies:
    "The moved file was changed or replaced, and the temporary copy listed below is incomplete. Move that copy to another folder, then retry.",
  missingOriginal:
    "The original file is missing or changed, so Tofu kept the temporary copy listed below, which may be incomplete. If a drive is disconnected, connect it and retry. Otherwise move that copy to another folder, then retry.",
  lostOriginal:
    "An original file is missing, so Tofu cannot undo this move and kept every copy. The missing file and its remaining copies are listed below. Connect its drive or put the original back, then retry.",
  replacedCopy:
    "The temporary copy listed below was replaced by another file. Move it to another folder, then retry.",
  storage:
    "Tofu could not finish moving or separating these files. Check that their drive is connected and writable, then retry.",
  unavailable:
    "The folder of the files listed below is unavailable. Connect its drive, then retry.",
  unverified:
    "The moved file may be incomplete. Move the old copy listed below to another folder, retry, and keep it until this torrent is verified.",
};

const keptCopy = (staged: string) => `${basename(dirname(staged))} (file ${basename(staged)})`;

export const copyChunkBytes = 4 * 1024 * 1024;

export function fileErrorCode(cause: unknown) {
  return cause instanceof Error && "code" in cause ? String(cause.code) : "";
}

export async function syncPath(path: string, flags: "r" | "r+") {
  await using handle = await open(path, flags);
  await handle.sync();
  const { dev } = await handle.stat();
  return { dev, path };
}

const fullSyncCommand = 51;

const macOS =
  process.platform === "darwin"
    ? dlopen("libSystem.B.dylib", {
        fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      }).symbols
    : null;

async function emptyDriveCache(path: string) {
  await using handle = await open(path, "r");
  macOS?.fcntl(handle.fd, fullSyncCommand);
}

export async function syncFolders(folders: string[]) {
  if (process.platform === "win32") {
    return;
  }
  const synced = await Promise.allSettled(folders.map((path) => syncPath(path, "r")));
  if (macOS) {
    const drives = new Map(
      synced.flatMap((result) =>
        result.status === "fulfilled" ? [[result.value.dev, result.value.path] as const] : [],
      ),
    );
    await Promise.allSettled([...drives.values()].map(emptyDriveCache));
  }
}

export async function fileDigest(path: string, signal?: AbortSignal) {
  const hasher = new Bun.CryptoHasher("sha256");
  await pipeline(
    createReadStream(path, { highWaterMark: copyChunkBytes }),
    async (chunks: AsyncIterable<Uint8Array>) => {
      for await (const chunk of chunks) {
        hasher.update(chunk);
      }
    },
    { signal },
  );
  return hasher.digest("hex");
}

export async function hardLinkFailure(existing: string, path: string) {
  const linked = await Effect.runPromise(
    Effect.result(Effect.tryPromise({ catch: (cause) => cause, try: () => link(existing, path) })),
  );
  return Result.isFailure(linked) ? { cause: linked.failure } : null;
}

async function replaceReservedName(file: JournaledFile) {
  const reserved = await open(file.target, "wx");
  await reserved.close();
  const current = await lstat(file.target);
  if (!current.isFile() || current.size > 0) {
    throw Object.assign(new Error("Another file took the destination name"), { code: "EEXIST" });
  }
  await rename(file.staged, file.target);
}

export async function publishFile(file: JournaledFile): Promise<JournaledFile> {
  await mkdir(dirname(file.target), { recursive: true });
  const refused = await hardLinkFailure(file.staged, file.target);
  if (file.sha256 === undefined || fileErrorCode(refused?.cause) === "EEXIST") {
    if (refused) {
      throw refused.cause;
    }
    return file;
  }
  if (refused) {
    await replaceReservedName(file);
  }
  const { ino, mtimeMs } = await lstat(file.target);
  return { ...file, published: { ino, mtimeMs } };
}

async function identity(path: string) {
  return await Effect.runPromise(
    Effect.tryPromise({
      catch: (cause) => cause,
      try: async () => {
        const { ino } = await lstat(path, { bigint: true });
        return Object.assign(await lstat(path), { exactIno: ino });
      },
    }).pipe(Effect.catchIf(missingPath, () => Effect.succeed(null))),
  );
}

type ObservedFile = Stats & { exactIno: bigint };

function sameFile(first: ObservedFile | null, second: ObservedFile | null) {
  return (
    first !== null &&
    second !== null &&
    first.exactIno !== 0n &&
    first.dev === second.dev &&
    first.exactIno === second.exactIno
  );
}

interface Copies {
  source: ObservedFile | null;
  staged: ObservedFile | null;
  target: ObservedFile | null;
}

interface Settlement {
  originalAway?: boolean;
  signal?: AbortSignal;
}

async function observe(file: JournaledFile, originalAway?: boolean): Promise<Copies> {
  const [source, staged, target] = await Promise.all([
    originalAway ? null : identity(file.source),
    identity(file.staged),
    identity(file.target),
  ]);
  return { source, staged, target };
}

async function sameContent(
  file: JournaledFile,
  path: string,
  observed: Stats,
  signal: AbortSignal | undefined,
  other?: string,
) {
  if (!observed.isFile() || observed.size !== file.size) {
    return false;
  }
  const expected = file.sha256 ?? (other && (await fileDigest(other, signal)));
  return expected !== undefined && (await fileDigest(path, signal)) === expected;
}

async function originalIntact(
  file: JournaledFile,
  source: Stats | null,
  signal: AbortSignal | undefined,
  copy?: string,
) {
  if (!source) {
    return false;
  }
  const unchanged =
    file.ino !== 0 &&
    source.ino === file.ino &&
    source.size === file.size &&
    source.mtimeMs === file.mtimeMs;
  return unchanged || (await sameContent(file, file.source, source, signal, copy));
}

export async function originalRemains(file: JournaledFile, signal: AbortSignal) {
  return await originalIntact(file, await identity(file.source), signal);
}

async function publishedByMove(
  file: JournaledFile,
  { source, staged, target }: Copies,
  signal: AbortSignal | undefined,
) {
  if (!target) {
    return false;
  }
  if (file.sha256 === undefined) {
    return sameFile(target, staged ?? source);
  }
  return (
    (target.isFile() && target.size === 0) || (await sameContent(file, file.target, target, signal))
  );
}

async function copyIntact(
  file: JournaledFile,
  path: string,
  copy: Stats,
  signal: AbortSignal | undefined,
) {
  return (
    copy.size === file.size &&
    (file.sha256 === undefined ||
      (copy.ino === file.published?.ino && copy.mtimeMs === file.published.mtimeMs) ||
      (await sameContent(file, path, copy, signal)))
  );
}

async function rollBackFile(
  file: JournaledFile,
  { signal }: Settlement,
): Promise<Unsettled | undefined> {
  const copies = await observe(file);
  if (!(copies.source || copies.staged || copies.target)) {
    return;
  }
  if (!copies.source) {
    const kept = [copies.staged && file.staged, copies.target && file.target];
    return {
      paths: [file.source, ...kept.filter((path) => path !== null)],
      reason: interruptedFileReasons.lostOriginal,
    };
  }
  const published = await publishedByMove(file, copies, signal);
  if (!(copies.staged || published)) {
    return;
  }
  const copy = copies.staged ? file.staged : file.target;
  if (!(await originalIntact(file, copies.source, signal, copy))) {
    return { paths: [copy], reason: interruptedFileReasons.missingOriginal };
  }
  if (published) {
    await rm(file.target);
  }
  await rm(file.staged, { force: true });
}

async function finishWithoutStagedCopy(
  file: JournaledFile,
  copies: Copies,
  signal: AbortSignal | undefined,
): Promise<Unsettled | undefined> {
  const { source, target } = copies;
  if (!(target || (await identity(dirname(file.staged))))) {
    return { paths: [file.target], reason: interruptedFileReasons.unavailable };
  }
  if (!source) {
    return;
  }
  const intact = await originalIntact(file, source, signal);
  const linked = file.sha256 !== undefined || sameFile(target, source);
  if (target && linked && (await copyIntact(file, file.target, target, signal))) {
    if (!intact) {
      return { paths: [file.source], reason: interruptedFileReasons.changedOriginal };
    }
    await rm(file.source);
    return;
  }
  return intact ? { paths: [file.source], reason: interruptedFileReasons.unverified } : undefined;
}

async function finishFile(
  file: JournaledFile,
  { originalAway, signal }: Settlement,
): Promise<Unsettled | undefined> {
  const observed = await observe(file, originalAway);
  const { source, staged, target } = observed;
  if (!staged) {
    return await finishWithoutStagedCopy(file, observed, signal);
  }
  const damaged = !(await copyIntact(file, file.staged, staged, signal));
  const replaced = target !== null && !sameFile(target, staged);
  if (!target) {
    await publishFile(file);
  } else if (replaced && !(await sameContent(file, file.target, target, signal))) {
    if (damaged) {
      return { paths: [file.staged], reason: interruptedFileReasons.damagedCopies };
    }
    return {
      paths: [file.target],
      reason: `The moved file listed below was changed or replaced. Tofu kept an intact copy in the hidden folder ${keptCopy(file.staged)}. Move the listed file to another folder, then retry to put the intact copy back.`,
    };
  }
  if (damaged && !replaced) {
    await rm(file.staged, { force: true });
    return (await originalIntact(file, source, signal))
      ? { paths: [file.source], reason: interruptedFileReasons.unverified }
      : undefined;
  }
  if (source) {
    if (!(await originalIntact(file, source, signal))) {
      return { paths: [file.source], reason: interruptedFileReasons.changedOriginal };
    }
    const compared =
      file.sha256 !== undefined ||
      sameFile(source, staged) ||
      (await sameContent(file, file.source, source, signal, file.target));
    if (!compared) {
      return { paths: [file.source], reason: interruptedFileReasons.unverified };
    }
    await rm(file.source);
  }
  await rm(file.staged, { force: true });
}

export function settleMovedFile(committed: boolean, file: JournaledFile, options: Settlement) {
  return committed ? finishFile(file, options) : rollBackFile(file, options);
}

export async function discardCopies(
  file: JournaledFile,
  inUse: () => boolean,
  signal: AbortSignal,
) {
  const copies = await observe(file);
  const published = !inUse() && (await publishedByMove(file, copies, signal));
  const used = inUse();
  if (published && !used) {
    await rm(file.target);
  }
  await rm(file.staged, { force: true });
  return { targetKept: copies.target !== null && !(published || used) };
}

export async function dropStagedCopy(visible: string, staged: string) {
  const [kept, copy] = await Promise.all([identity(visible), identity(staged)]);
  if (copy && sameFile(kept, copy)) {
    await rm(staged);
    return true;
  }
  return copy === null;
}
