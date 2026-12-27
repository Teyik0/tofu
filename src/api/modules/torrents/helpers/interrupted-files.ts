import type { Stats } from "node:fs";
import { link, lstat, mkdir, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";

import { Effect } from "effect";

import { missingPath } from "./storage-paths";

type FileIdentity = Pick<Stats, "dev" | "ino">;

export interface JournaledFile extends FileIdentity {
  mtimeMs: number;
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
  missingOriginal:
    "The original file is missing or changed, so Tofu kept the temporary copy listed below, which may be incomplete. If a drive is disconnected, connect it and retry. Otherwise move that copy to another folder, then retry.",
  replacedCopy:
    "The temporary copy listed below was replaced by another file. Move it to another folder, then retry.",
  storage:
    "Tofu could not finish moving or separating these files. Check that their drive is connected and writable, then retry.",
  unavailable:
    "The folder of the files listed below is unavailable. Connect its drive, then retry.",
  unusableCopies:
    "The moved file changed and Tofu has no intact copy to put back. Remove this torrent without deleting its files, then add it again in the folder of the file listed below.",
  unverified:
    "Tofu can no longer compare the moved file with the old copy listed below. Move the old copy to another folder, retry, and keep it until this torrent is verified.",
};

const keptCopy = (staged: string) => `${basename(dirname(staged))} (file ${basename(staged)})`;

async function identity(path: string) {
  return await Effect.runPromise(
    Effect.tryPromise({ catch: (cause) => cause, try: () => lstat(path) }).pipe(
      Effect.catchIf(missingPath, () => Effect.succeed(null)),
    ),
  );
}

function sameFile(first: FileIdentity | null, second: FileIdentity | null) {
  return first !== null && second !== null && first.dev === second.dev && first.ino === second.ino;
}

async function observe(file: JournaledFile) {
  const [source, staged, target] = await Promise.all(
    [file.source, file.staged, file.target].map((path) => identity(path)),
  );
  const unchanged =
    source?.dev === file.dev &&
    source.ino === file.ino &&
    source.size === file.size &&
    source.mtimeMs === file.mtimeMs;
  return { source: source ?? null, staged: staged ?? null, target: target ?? null, unchanged };
}

async function rollBackFile(file: JournaledFile): Promise<Unsettled | undefined> {
  const { staged, target, unchanged } = await observe(file);
  if (!staged) {
    return;
  }
  if (!unchanged) {
    return { paths: [file.staged], reason: interruptedFileReasons.missingOriginal };
  }
  if (sameFile(target, staged)) {
    await rm(file.target);
  }
  await rm(file.staged);
}

async function finishFile(file: JournaledFile): Promise<Unsettled | undefined> {
  const { source, staged, target, unchanged } = await observe(file);
  if (!staged) {
    if (!(target || (await identity(dirname(file.staged))))) {
      return { paths: [file.target], reason: interruptedFileReasons.unavailable };
    }
    return unchanged
      ? { paths: [file.source], reason: interruptedFileReasons.unverified }
      : undefined;
  }
  if (staged.size !== file.size) {
    return {
      paths: [unchanged ? file.source : file.target],
      reason: interruptedFileReasons.unusableCopies,
    };
  }
  if (!target) {
    await mkdir(dirname(file.target), { recursive: true });
    await link(file.staged, file.target);
  } else if (!sameFile(target, staged)) {
    return {
      paths: [file.target],
      reason: `The moved file listed below was changed or replaced. Tofu kept an intact copy in the hidden folder ${keptCopy(file.staged)}. Move the listed file to another folder, then retry to put the intact copy back.`,
    };
  }
  if (source) {
    if (!unchanged) {
      return { paths: [file.source], reason: interruptedFileReasons.changedOriginal };
    }
    await rm(file.source);
  }
  await rm(file.staged);
}

export function settleMovedFile(committed: boolean, file: JournaledFile) {
  return committed ? finishFile(file) : rollBackFile(file);
}

export async function dropStagedCopy(visible: string, staged: string) {
  const [kept, copy] = await Promise.all([identity(visible), identity(staged)]);
  if (copy && sameFile(kept, copy)) {
    await rm(staged);
    return true;
  }
  return copy === null;
}
