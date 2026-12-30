import { dlopen, FFIType } from "bun:ffi";
import type { Stats } from "node:fs";
import { createReadStream, lstatSync } from "node:fs";
import { link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { pipeline } from "node:stream/promises";

import { Effect, Result } from "effect";

import { missingPath, parentDirectories } from "./storage-paths";

type FileIdentity = Pick<Stats, "dev" | "ino">;

export interface JournaledFile extends FileIdentity {
  mtimeMs: number;
  published?: { ino: number; mtimeMs: number };
  resumedBy?: string;
  resumedIndex?: number;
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

export type ObservedFile = Stats & { exactIno: bigint };

export interface ProvenFile {
  observed: ObservedFile;
  path: string;
}

export type SurvivingData = ProvenFile | "linked";

export async function observedFile(path: string): Promise<ObservedFile | null> {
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

function presentFile(path: string): ObservedFile | null {
  const exact = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const current = lstatSync(path, { throwIfNoEntry: false });
  return exact && current ? Object.assign(current, { exactIno: exact.ino }) : null;
}

function sameFile(first: ObservedFile | null, second: ObservedFile | null) {
  return (
    first !== null &&
    second !== null &&
    first.exactIno !== 0n &&
    first.dev === second.dev &&
    first.exactIno === second.exactIno
  );
}

function stillProven(current: ObservedFile | null, proven: ObservedFile) {
  return (
    current !== null &&
    current.dev === proven.dev &&
    current.exactIno === proven.exactIno &&
    current.size === proven.size &&
    current.mtimeMs === proven.mtimeMs
  );
}

function survives(kept: SurvivingData, deleted: ObservedFile) {
  const linked = deleted.nlink > 1;
  if (kept === "linked") {
    return linked;
  }
  const current = presentFile(kept.path);
  return stillProven(current, kept.observed) && (linked || !sameFile(current, deleted));
}

export async function deleteProvenFile(
  { observed, path }: ProvenFile,
  kept: SurvivingData,
  claimed: (path: string) => boolean,
): Promise<"claimed" | "deleted" | "replaced" | "unproven"> {
  const current = presentFile(path);
  if (!current) {
    return "deleted";
  }
  if (!stillProven(current, observed)) {
    return "replaced";
  }
  if (claimed(path)) {
    return "claimed";
  }
  if (!survives(kept, current)) {
    return "unproven";
  }
  await rm(path);
  return "deleted";
}

interface Copies {
  source: ObservedFile | null;
  staged: ObservedFile | null;
  target: ObservedFile | null;
}

interface Settlement {
  claimed: (path: string) => boolean;
  keep: (path: string) => void;
  originalAway?: boolean;
  signal?: AbortSignal;
}

async function deleteCopy(
  file: ProvenFile,
  kept: SurvivingData,
  { claimed, keep }: Settlement,
  reasons: { replaced: string | null; unproven: string },
): Promise<Unsettled | undefined> {
  const outcome = await deleteProvenFile(file, kept, claimed);
  if (outcome === "deleted") {
    return;
  }
  const reason = outcome === "claimed" ? null : reasons[outcome];
  if (reason) {
    return { paths: [file.path], reason };
  }
  keep(file.path);
}

async function observe(file: JournaledFile, originalAway?: boolean): Promise<Copies> {
  const [source, staged, target] = await Promise.all([
    originalAway ? null : observedFile(file.source),
    observedFile(file.staged),
    observedFile(file.target),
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
  return await originalIntact(file, await observedFile(file.source), signal);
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

const originalReasons = {
  replaced: interruptedFileReasons.changedOriginal,
  unproven: interruptedFileReasons.unverified,
};

const stagedReasons = {
  replaced: interruptedFileReasons.replacedCopy,
  unproven: interruptedFileReasons.unverified,
};

const undoneReasons = {
  replaced: interruptedFileReasons.replacedCopy,
  unproven: interruptedFileReasons.missingOriginal,
};

async function deletePublished(
  file: JournaledFile,
  { staged, target }: Copies,
  published: boolean,
  kept: SurvivingData,
  settlement: Settlement,
) {
  if (target && !published) {
    settlement.keep(file.target);
  }
  const refused =
    target &&
    published &&
    (await deleteCopy({ observed: target, path: file.target }, kept, settlement, {
      ...undoneReasons,
      replaced: null,
    }));
  if (refused) {
    return refused;
  }
  if (staged) {
    return await deleteCopy(
      { observed: staged, path: file.staged },
      kept,
      settlement,
      undoneReasons,
    );
  }
}

async function rollBackFile(
  file: JournaledFile,
  settlement: Settlement,
): Promise<Unsettled | undefined> {
  const { signal } = settlement;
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
  const copy = copies.staged ? file.staged : file.target;
  if ((copies.staged || published) && !(await originalIntact(file, copies.source, signal, copy))) {
    return { paths: [copy], reason: interruptedFileReasons.missingOriginal };
  }
  const original = { observed: copies.source, path: file.source };
  return await deletePublished(file, copies, published, original, settlement);
}

function changedOriginal(
  { source }: JournaledFile,
  { claimed, keep }: Settlement,
): Unsettled | undefined {
  if (!claimed(source)) {
    return { paths: [source], reason: interruptedFileReasons.changedOriginal };
  }
  keep(source);
}

async function finishWithoutStagedCopy(
  file: JournaledFile,
  { source, target }: Copies,
  settlement: Settlement,
): Promise<Unsettled | undefined> {
  const { signal } = settlement;
  if (!(target || (await observedFile(dirname(file.staged))))) {
    return { paths: [file.target], reason: interruptedFileReasons.unavailable };
  }
  if (!source) {
    return;
  }
  const intact = await originalIntact(file, source, signal);
  const linked = file.sha256 !== undefined || sameFile(target, source);
  if (target && linked && (await copyIntact(file, file.target, target, signal))) {
    if (!intact) {
      return changedOriginal(file, settlement);
    }
    return await deleteCopy(
      { observed: source, path: file.source },
      { observed: target, path: file.target },
      settlement,
      originalReasons,
    );
  }
  return intact ? { paths: [file.source], reason: interruptedFileReasons.unverified } : undefined;
}

async function publishAgain(file: JournaledFile) {
  await publishFile(file);
  await syncFolders(parentDirectories(dirname(dirname(file.staged)), [file.target], true));
  return await observedFile(file.target);
}

async function deleteOriginal(
  file: JournaledFile,
  { source, staged }: { source: ObservedFile; staged: ObservedFile },
  moved: ProvenFile,
  settlement: Settlement,
): Promise<Unsettled | undefined> {
  const { signal } = settlement;
  if (!(await originalIntact(file, source, signal))) {
    return changedOriginal(file, settlement);
  }
  const compared =
    file.sha256 !== undefined ||
    sameFile(source, staged) ||
    (await sameContent(file, file.source, source, signal, file.target));
  if (!compared) {
    return { paths: [file.source], reason: interruptedFileReasons.unverified };
  }
  return await deleteCopy(
    { observed: source, path: file.source },
    moved,
    settlement,
    originalReasons,
  );
}

async function finishFile(
  file: JournaledFile,
  settlement: Settlement,
): Promise<Unsettled | undefined> {
  const { originalAway, signal } = settlement;
  const copies = await observe(file, originalAway);
  const { source, staged } = copies;
  if (!staged) {
    return await finishWithoutStagedCopy(file, copies, settlement);
  }
  const damaged = !(await copyIntact(file, file.staged, staged, signal));
  const target = copies.target ?? (await publishAgain(file));
  if (!target) {
    return { paths: [file.staged], reason: interruptedFileReasons.unavailable };
  }
  const replaced = copies.target !== null && !sameFile(target, staged);
  if (replaced && !(await sameContent(file, file.target, target, signal))) {
    if (damaged) {
      return { paths: [file.staged], reason: interruptedFileReasons.damagedCopies };
    }
    return {
      paths: [file.target],
      reason: `The moved file listed below was changed or replaced. Tofu kept an intact copy in the hidden folder ${keptCopy(file.staged)}. Move the listed file to another folder, then retry to put the intact copy back.`,
    };
  }
  const moved = { observed: target, path: file.target };
  const discardStaged = () =>
    deleteCopy({ observed: staged, path: file.staged }, moved, settlement, stagedReasons);
  if (damaged && !replaced) {
    const refused = await discardStaged();
    return (await originalIntact(file, source, signal))
      ? { paths: [file.source], reason: interruptedFileReasons.unverified }
      : refused;
  }
  const refused = source && (await deleteOriginal(file, { source, staged }, moved, settlement));
  return refused ?? (await discardStaged());
}

export function settleMovedFile(committed: boolean, file: JournaledFile, settlement: Settlement) {
  return committed ? finishFile(file, settlement) : rollBackFile(file, settlement);
}

export async function discardCopies(
  file: JournaledFile,
  kept: SurvivingData,
  settlement: Settlement,
) {
  const copies = await observe(file);
  const published =
    !settlement.claimed(file.target) && (await publishedByMove(file, copies, settlement.signal));
  return (await deletePublished(file, copies, published, kept, settlement)) === undefined;
}

export async function dropStagedCopy(
  visible: string,
  staged: string,
  claimed: Settlement["claimed"],
) {
  const [kept, copy] = await Promise.all([observedFile(visible), observedFile(staged)]);
  if (!(kept && copy && sameFile(kept, copy))) {
    return copy === null;
  }
  const outcome = await deleteProvenFile(
    { observed: copy, path: staged },
    { observed: kept, path: visible },
    claimed,
  );
  return outcome === "deleted";
}
