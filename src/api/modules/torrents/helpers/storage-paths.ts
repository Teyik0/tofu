import { createHash } from "node:crypto";
import {
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
} from "node:fs";
import { access, readdir } from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve as resolvePath,
  sep,
} from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { logOperation } from "../../../lib/logger.plugin";
import type { EngineContext, EngineState, Entry, FinishedFile, StorageClaim } from "./entries";
import {
  exactLstat,
  exactLstatSync,
  exactStats,
  fileIdentity,
  identityKey,
  keepsNumber,
  sameIdentity,
  sameNumber,
  withCurrentNumber,
} from "./file-identity";
import type { ExactStats } from "./file-identity";
import type { Metainfo } from "./metainfo";
import { hasPadding } from "./metainfo";
import type { StorageIdentity, StoredFileIdentity } from "./storage";
import { datedLate, datedRecently, fatDates, onNetworkShare } from "./storage";
import type { FileStats } from "./types";

function errorCode(cause: unknown) {
  return cause instanceof Error && "code" in cause ? String(cause.code) : null;
}

/** A filesystem failure caused by a path that does not exist. */
export function missingPath(cause: unknown) {
  return errorCode(cause) === "ENOENT";
}

export async function presentFile(path: string) {
  return await Effect.runPromise(
    Effect.tryPromise({ catch: (cause) => cause, try: () => exactLstat(path) }).pipe(
      Effect.catchIf(missingPath, () => Effect.succeed(null)),
    ),
  );
}

/** The file's identity, or null when it does not exist; other filesystem failures propagate. */
export async function storedFile(path: string) {
  const stored = await presentFile(path);
  if (stored?.isFile()) {
    await access(path, constants.R_OK);
  }
  return stored;
}

export function recordedFiles({ storageFiles }: Entry) {
  return new Map(storageFiles.map((file) => [file.path, file]));
}

export const writesFinishedFile = (
  { readOnly, reselected, torrent }: Entry,
  { path, progress }: FileStats,
  before: StoredFileIdentity | undefined,
) =>
  progress === 1 &&
  !before?.complete &&
  !readOnly &&
  (Boolean(torrent?.received) || reselected?.has(path) === true);

type FoundFile = Pick<StoredFileIdentity, "birthtimeMs" | "exactIno" | "ino" | "mtimeMs" | "size">;

export const sameFileState = (stored: FoundFile, recorded: StoredFileIdentity) =>
  sameNumber(stored, recorded) &&
  stored.size === recorded.size &&
  stored.mtimeMs === recorded.mtimeMs;

export function recordedFile(recorded: StoredFileIdentity | undefined, path: string) {
  const stored = recorded && exactLstatSync(path);
  return stored !== undefined && recorded !== undefined && sameFileState(stored, recorded);
}

function replacedFile(recorded: StoredFileIdentity | undefined, path: string, length: number) {
  const stored = exactLstatSync(path);
  if (!stored) {
    return false;
  }
  if (!recorded || stored.size > length) {
    return stored.size > length;
  }
  return recorded.complete
    ? !recordedFile(recorded, path)
    : !sameNumber(stored, recorded) || stored.size < recorded.size;
}

export function realFolder({ detail, storageRoot }: Entry) {
  const folder = resolvePath(detail.savePath);
  const linked = lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink();
  return (linked && storageRoot?.canonicalPath) || detail.savePath;
}

/** Resolves a torrent file inside its save path, refusing traversal and symbolic links. */
export function storagePath(savePath: string, filePath: string) {
  const path = resolvePath(savePath, filePath);
  const within = relative(savePath, path);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    return problem(400, { detail: "File path outside the download folder" });
  }
  let parent = savePath;
  for (const part of within.split(sep)) {
    const component = join(parent, part);
    parent = component;
    // The first missing component ends the walk; other filesystem failures propagate.
    const inspected = lstatSync(component, { throwIfNoEntry: false });
    if (!inspected) {
      break;
    }
    if (inspected.isSymbolicLink()) {
      return problem(409, { detail: "A symbolic link is present in the file path" });
    }
  }
  return path;
}

function describedFile(path: string, stored: ExactStats) {
  return {
    createdAt: stored.birthtimeMs,
    mark: `${stored.exactIno ?? stored.ino}:${stored.birthtimeMs}`,
    path,
    size: stored.size,
    stored,
  };
}

function diskFile({ detail }: Entry, file: FileStats) {
  const path = storagePath(detail.savePath, file.path);
  if (path instanceof ElysiaStatus) {
    return null;
  }
  const stored = exactLstatSync(path);
  return stored ? describedFile(path, stored) : null;
}

export function claimFiles(entry: Entry, claimed: (file: FileStats) => boolean) {
  const known = entry.openedFiles;
  entry.openedFiles = entry.detail.files.map((file) => {
    if (claimed(file) || (!known && file.priority !== "skip")) {
      const stored = Effect.runSync(Effect.result(Effect.try(() => diskFile(entry, file))));
      return Result.isSuccess(stored) ? (stored.success?.mark ?? null) : null;
    }
    return known?.[file.index] ?? null;
  });
}

function openedFile(
  opened: string | null | undefined,
  { createdAt, mark, path }: { createdAt: number; mark: string; path: string },
) {
  const [number, created] = opened?.split(":") ?? [];
  if (created !== String(createdAt)) {
    return false;
  }
  return keepsNumber(path, { ino: Number(number) }) ? opened === mark : createdAt > 0;
}

type DiskFile = NonNullable<ReturnType<typeof diskFile>>;

export function foreignData(
  entry: Entry,
  file: FileStats,
  { found, recorded }: { found: DiskFile; recorded: StoredFileIdentity | undefined },
) {
  return (
    found.size > 0 &&
    !openedFile(entry.openedFiles?.[file.index], found) &&
    !(recorded && sameFileState(found.stored, recorded))
  );
}

export function foreignFile(
  entry: Entry,
  file: FileStats,
  records?: ReadonlyMap<string, StoredFileIdentity>,
) {
  const stored = Effect.runSync(Effect.result(Effect.try(() => diskFile(entry, file))));
  if (Result.isFailure(stored) || stored.success === null) {
    return false;
  }
  const recorded = (records ?? recordedFiles(entry)).get(file.path);
  return foreignData(entry, file, { found: stored.success, recorded });
}

export function matchesRecord(recorded: StoredFileIdentity, stored: FoundFile, path: string) {
  const created = recorded.birthtimeMs ?? stored.birthtimeMs;
  const found = { ...stored, dev: recorded.dev };
  return (
    created === stored.birthtimeMs &&
    sameFileState(stored, withCurrentNumber(recorded, found, path))
  );
}

export function finishedIdentity(
  { file, stored }: FinishedFile,
  { redated, verified }: { redated?: number | null; verified: boolean },
): StoredFileIdentity {
  return {
    complete: true,
    ...fileIdentity(stored),
    birthtimeMs: stored.birthtimeMs,
    mtimeMs: redated ?? stored.mtimeMs,
    path: file.path,
    size: stored.size,
    verified,
  };
}

export async function changedSinceSeen({ seen }: Entry, { file, path, stored }: FinishedFile) {
  const looked = seen?.get(file.path);
  if (looked === undefined) {
    return false;
  }
  const first = (await looked)?.get(file.path);
  return !(first && matchesRecord(finishedIdentity(first, { verified: false }), stored, path));
}

export async function rememberChange(entry: Entry, file: FileStats) {
  const path = storagePath(entry.detail.savePath, file.path);
  const stored = path instanceof ElysiaStatus ? null : await presentFile(path);
  const changed =
    stored !== null &&
    (recordedFiles(entry).get(file.path)?.verified === false ||
      (await changedSinceSeen(entry, { file, path: String(path), stored })));
  if (changed) {
    entry.seen?.set(file.path, null);
  } else {
    entry.seen?.delete(file.path);
  }
}

export function forgetSeen({ seen, storageFiles }: Entry) {
  for (const { complete, path } of storageFiles) {
    if (complete) {
      seen?.delete(path);
    }
  }
}

function unchangedRecord(entry: Entry, recorded: StoredFileIdentity) {
  const path = storagePath(entry.detail.savePath, recorded.path);
  const stored = path instanceof ElysiaStatus ? undefined : exactLstatSync(path);
  return stored && !(path instanceof ElysiaStatus) ? matchesRecord(recorded, stored, path) : null;
}

export function changedSince(entry: Entry, recorded: StoredFileIdentity | undefined) {
  return recorded?.complete === true && unchangedRecord(entry, recorded) === false;
}

export function recordedAbsent(entry: Entry, recorded: StoredFileIdentity | undefined) {
  return recorded?.complete === true && unchangedRecord(entry, recorded) === null;
}

function currentRecord(recorded: StoredFileIdentity, stored: ExactStats): StoredFileIdentity {
  const { birthtimeMs, mtimeMs, size } = stored;
  return { ...recorded, exactIno: undefined, ...fileIdentity(stored), birthtimeMs, mtimeMs, size };
}

export function movedRecord(entry: Entry, recorded: StoredFileIdentity) {
  const path = storagePath(entry.detail.savePath, recorded.path);
  const stored = path instanceof ElysiaStatus ? undefined : exactLstatSync(path);
  return stored ? currentRecord(recorded, stored) : recorded;
}

async function recordWithLateDate(entry: Entry, record: StoredFileIdentity) {
  const path = storagePath(entry.detail.savePath, record.path);
  if (!record.complete || path instanceof ElysiaStatus) {
    return record;
  }
  const stored = await presentFile(path);
  if (!(stored && datedLate(record, stored))) {
    return record;
  }
  const dated = { ...record, mtimeMs: stored.mtimeMs, verified: false };
  return matchesRecord(dated, stored, path) ? dated : record;
}

export async function acceptLateShareDates(entry: Entry) {
  if (!(await onNetworkShare(entry.detail.savePath))) {
    return;
  }
  const records: StoredFileIdentity[] = [];
  for (const record of entry.storageFiles) {
    // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
    records.push(await recordWithLateDate(entry, record));
  }
  entry.storageFiles = records;
}

export function unselectedRecords(entry: Entry) {
  const recorded = recordedFiles(entry);
  return entry.detail.files.flatMap((file) => {
    const record = file.priority === "skip" ? recorded.get(file.path) : undefined;
    return record?.complete ? [{ file, record }] : [];
  });
}

export async function recordUnseenFiles(entry: Entry) {
  const { detail, placed, storageClaimed } = entry;
  const recorded = recordedFiles(entry);
  const unseen = detail.files.filter(
    ({ index, path, priority, progress }) =>
      progress === 1 &&
      priority !== "skip" &&
      placed?.[index] !== false &&
      !recorded.get(path)?.complete,
  );
  for (const file of storageClaimed ? unseen : []) {
    const path = storagePath(detail.savePath, file.path);
    // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
    const stored = path instanceof ElysiaStatus ? null : await presentFile(path);
    if (stored?.isFile() && !foreignFile(entry, file, recorded)) {
      const { birthtimeMs, mtimeMs, size } = stored;
      const identity = { ...fileIdentity(stored), birthtimeMs, mtimeMs, path: file.path, size };
      const marked = recorded.get(file.path)?.verified === false ? { verified: false } : {};
      recorded.set(file.path, { ...identity, complete: true, ...marked });
    }
  }
  entry.storageFiles = [...recorded.values()];
}

export async function unselectedOnDisk(entry: Entry) {
  const present: {
    current: StoredFileIdentity;
    file: FileStats;
    found: DiskFile;
    kept: boolean;
  }[] = [];
  for (const { file, record } of unselectedRecords(entry)) {
    const path = storagePath(entry.detail.savePath, file.path);
    // biome-ignore lint/performance/noAwaitInLoops: bound filesystem work within a torrent.
    const stored = path instanceof ElysiaStatus ? null : await presentFile(path);
    if (stored && !(path instanceof ElysiaStatus)) {
      present.push({
        current: currentRecord(record, stored),
        file,
        found: describedFile(path, stored),
        kept: matchesRecord(record, stored, path),
      });
    }
  }
  return present;
}

export function bytesSharedWithLost(entry: Entry, parsed: Metainfo, kept: ReadonlySet<string>) {
  const { files = [], pieceLength = 0 } = parsed;
  const recorded = recordedFiles(entry);
  const spans = entry.detail.files.map((file) => {
    const start = files[file.index]?.offset ?? 0;
    const end = start + file.length;
    const pieces = new Set(
      [start, end - 1].map((position) => Math.floor(position / pieceLength) * pieceLength),
    );
    const known = recorded.get(file.path)?.complete === true;
    const lost =
      file.priority === "skip"
        ? !kept.has(file.path) && (known || entry.imported !== undefined)
        : file.downloaded === 0;
    const holdsBytes = file.length > 0 && !hasPadding(parsed, file.index);
    return { end, lost: lost && holdsBytes, pieces, start };
  });
  const lostFiles = new Map<number, number>();
  for (const piece of spans.flatMap(({ lost, pieces }) => (lost ? [...pieces] : []))) {
    lostFiles.set(piece, (lostFiles.get(piece) ?? 0) + 1);
  }
  return spans.map(({ end, lost, pieces, start }) =>
    [...pieces]
      .filter((piece) => (lostFiles.get(piece) ?? 0) > (lost ? 1 : 0))
      .map((piece) => Math.min(end, piece + pieceLength) - Math.max(start, piece))
      .reduce((sum, bytes) => sum + bytes, 0),
  );
}

export function reopenRecords(entry: Entry, written: (file: FileStats) => boolean) {
  const files = new Map(entry.detail.files.map((file) => [file.path, file]));
  entry.storageFiles = entry.storageFiles.map((record) => {
    const file = files.get(record.path);
    return record.complete &&
      file !== undefined &&
      file.priority !== "skip" &&
      written(file) &&
      unchangedRecord(entry, record)
      ? { ...record, complete: false }
      : record;
  });
}

export function changedFileMessage(path: string) {
  return `The file ${path} changed while it was not selected, so Tofu did not touch it. Move it to another folder, then select it again to download it. If only its date changed, verify the torrent first.`;
}

export function foreignFileMessage(path: string) {
  return `Tofu did not create the file that is already at ${path}, so it was not changed. Verify the torrent to use this file, or move it to another folder.`;
}

export function foreignSelection(entry: Entry) {
  const { openedFiles, placed, readOnly, storageClaimed, validateRetained } = entry;
  const records = recordedFiles(entry);
  return !openedFiles || readOnly || !storageClaimed || validateRetained
    ? []
    : entry.detail.files.filter(
        (file) =>
          file.priority !== "skip" &&
          (file.progress !== 1 || placed?.[file.index] === false) &&
          foreignFile(entry, file, records),
      );
}

export function sharesFiles({ detail }: Entry) {
  return detail.files.some((file) => {
    const path = storagePath(detail.savePath, file.path);
    return (
      !(path instanceof ElysiaStatus) &&
      (lstatSync(path, { throwIfNoEntry: false })?.nlink ?? 0) > 1
    );
  });
}

export function hasOwnFolder({ id, savePath }: Entry["detail"]) {
  return basename(savePath) === id;
}

const engineFilesInlineMax = 64;

export const datedWhenClosed = ({ detail, torrent }: Entry, stored: ExactStats) =>
  process.platform === "win32" &&
  detail.files.length > engineFilesInlineMax &&
  Boolean(torrent?.received) &&
  fatDates(stored) &&
  datedRecently(stored);

export function closingFiles(entry: Entry) {
  settleClosedFiles(entry);
  if (entry.redate) {
    return entry.redate;
  }
  const closing = entry.storageFiles.flatMap((file) => {
    if (!file.complete || file.mtimeMs % 10 !== 0) {
      return [];
    }
    const path = resolvePath(entry.detail.savePath, file.path);
    const found = Effect.runSync(Effect.result(Effect.try(() => exactLstatSync(path))));
    const stored = Result.getOrUndefined(found);
    const late = stored !== undefined && datedWhenClosed(entry, stored);
    const dated = late ? { ...file, mtimeMs: stored.mtimeMs } : file;
    return stored && sameFileState(stored, dated) ? [{ file, path }] : [];
  });
  return () => {
    entry.redate = undefined;
    const dated = new Map<string, Partial<StoredFileIdentity>>();
    for (const { file, path } of closing) {
      const closed = Effect.runSync(Effect.result(Effect.try(() => exactLstatSync(path))));
      const stored = Result.getOrUndefined(closed);
      if (
        stored?.size === file.size &&
        stored.mtimeMs !== file.mtimeMs &&
        stored.birthtimeMs % 10 === 0 &&
        sameNumber(stored, file)
      ) {
        dated.set(file.path, { mtimeMs: stored.mtimeMs, verified: false });
      }
    }
    if (dated.size > 0) {
      entry.storageFiles = entry.storageFiles.map((file) =>
        file.complete ? { ...file, ...dated.get(file.path) } : file,
      );
    }
  };
}

export function settleClosedFiles(entry: Entry) {
  const { redate, storageFiles, torrent } = entry;
  if (!torrent?.selecting) {
    redate?.();
  }
  return entry.storageFiles !== storageFiles;
}

/** The parent directories of each path below the root, deepest first. */
export function parentDirectories(root: string, paths: string[], includeRoot: boolean) {
  const directories = new Set<string>(includeRoot ? [root] : []);
  const base = resolvePath(root);
  for (const path of paths) {
    let parent = dirname(resolvePath(base, path));
    // A root given with a trailing separator must not walk past it.
    while (parent !== base && parent.startsWith(`${base}${sep}`)) {
      directories.add(parent);
      parent = dirname(parent);
    }
  }
  return [...directories].sort((a, b) => b.length - a.length);
}

const enginePartsHeaderBytes = 32;
const enginePartsFile = /^\.zigtorrent(?:-(?<owner>[0-9a-f]+))?\.parts$/u;
const oldPartsName = ".zigtorrent.parts";

export async function ownsPartsFile(path: string, id: string) {
  const header = await Effect.runPromise(
    Effect.tryPromise({
      catch: (cause) => cause,
      try: () => Bun.file(path).slice(4, 24).bytes(),
    }).pipe(Effect.catchIf(missingPath, () => Effect.succeed(null))),
  );
  return header !== null && Buffer.compare(header, Buffer.from(id, "hex")) === 0;
}

export function movesPartsFile({ detail }: Entry, partsPaths: string[]) {
  const shared = detail.files.some((file) => file.path.includes("/"));
  return partsPaths.some((path) => {
    const stored = lstatSync(path, { throwIfNoEntry: false });
    return stored !== undefined && (shared || stored.size > enginePartsHeaderBytes);
  });
}

export function enginePartsPath(savePath: string, id: string, path: string) {
  const [root = "", ...nested] = path.split("/");
  if (nested.length === 0) {
    const name = createHash("sha256").update(Buffer.from(id, "hex")).update(root).digest("hex");
    return join(savePath, `.zigtorrent-${name}.parts`);
  }
  return join(savePath, root, `.zigtorrent-${id}.parts`);
}

export function entryPartsPath({ detail }: Entry, folder: string) {
  const [first] = detail.files;
  return first ? enginePartsPath(folder, detail.id, first.path) : null;
}

function oldPartsPath({ detail }: Entry, folder: string) {
  const [root, ...nested] = detail.files[0]?.path.split("/") ?? [];
  return root && nested.length > 0 ? join(folder, root, oldPartsName) : null;
}

export async function ownPartsPath(entry: Entry, folder: string) {
  const path = [entryPartsPath(entry, folder), oldPartsPath(entry, folder)].find(
    (candidate) => candidate !== null && existsSync(candidate),
  );
  return path && (await ownsPartsFile(path, entry.detail.id)) ? path : null;
}

export async function enginePartsFiles(savePath: string, id: string, paths: string[]) {
  const listed = await Promise.all(
    parentDirectories(savePath, paths, true)
      .filter((folder) => existsSync(folder))
      .map(async (folder) => (await readdir(folder)).map((name) => ({ folder, name }))),
  );
  const owned = await Promise.all(
    listed
      .flat()
      .filter(({ name }) => {
        const owner = name.match(enginePartsFile)?.groups?.owner;
        return enginePartsFile.test(name) && (owner?.length !== id.length || owner === id);
      })
      .map(async ({ folder, name }) => {
        const path = join(folder, name);
        return (await ownsPartsFile(path, id)) ? [path] : [];
      }),
  );
  return owned.flat();
}

const caseInsensitive = process.platform === "darwin" || process.platform === "win32";

function foldedName(path: string) {
  return path.normalize("NFC").toLowerCase().toUpperCase().normalize("NFC");
}

export function foldedPath(path: string) {
  return caseInsensitive ? foldedName(path) : path;
}

function sameFile(first: string, second: string) {
  const [one, other] = [first, second].map(exactLstatSync);
  return one !== undefined && other !== undefined && sameIdentity(one, other);
}

function canonicalFolder(folder: string) {
  const real = Effect.runSync(Effect.result(Effect.try(() => realpathSync.native(folder))));
  return Result.isSuccess(real) ? real.success : folder;
}

function canonicalFile(path: string) {
  return join(canonicalFolder(dirname(path)), basename(path));
}

export type FileEvidence = "changed" | "none" | "unreadable" | "verified";

function fileEvidence(
  entry: Entry,
  file: FileStats,
  recorded: StoredFileIdentity | undefined,
  path: string,
): FileEvidence {
  if (!entry.validateRetained && (file.downloaded === 0 || entry.detail.pieces === 0)) {
    return "none";
  }
  const present = Effect.runSync(
    Effect.result(Effect.try(() => lstatSync(path, { throwIfNoEntry: false }) !== undefined)),
  );
  if (Result.isSuccess(present) && !present.success) {
    return "none";
  }
  const unchanged = Effect.runSync(Effect.result(Effect.try(() => recordedFile(recorded, path))));
  if (Result.isFailure(unchanged)) {
    return "unreadable";
  }
  return unchanged.success ? "verified" : "changed";
}

export function deletionEvidence(
  entry: Entry,
  file: FileStats,
  recorded: StoredFileIdentity | undefined,
  path: string,
): FileEvidence {
  if (!entry.storageClaimed || entry.validateRetained) {
    return fileEvidence(entry, file, recorded, path);
  }
  if (!recorded && file.priority === "skip" && file.downloaded === 0) {
    return "none";
  }
  const replaced = Effect.runSync(
    Effect.result(Effect.try(() => replacedFile(recorded, path, file.length))),
  );
  if (Result.isFailure(replaced)) {
    return "unreadable";
  }
  return replaced.success ? "changed" : "verified";
}

export interface StorageReservations {
  get: (key: string) => Entry | undefined;
  has: (key: string) => boolean;
  key: (savePath: string, filePath: string) => string | ElysiaStatus<409, { detail: string }>;
  keys: () => string[];
  unconfirmed: (key: string) => Entry | undefined;
}

function keysByName(paths: Iterable<string>) {
  const names = new Map<string, string[]>();
  for (const key of paths) {
    const name = foldedName(key);
    const keys = names.get(name);
    if (keys) {
      keys.push(key);
    } else {
      names.set(name, [key]);
    }
  }
  return names;
}

function sameDirectoryEntry(path: string, other: string) {
  if (!sameFile(path, other)) {
    return false;
  }
  if (lstatSync(path).nlink === 1) {
    return true;
  }
  const folder = dirname(path);
  if (!sameFile(folder, dirname(other))) {
    return false;
  }
  const [name, otherName] = [basename(path), basename(other)];
  const listed = new Set(readdirSync(folder));
  return name === otherName || !(listed.has(name) && listed.has(otherName));
}

export function sameFileKeys(shared: StorageReservations) {
  const names = keysByName(caseInsensitive ? [] : shared.keys());
  return (key: string) => [
    key,
    ...(names.get(foldedName(key)) ?? []).filter((other) => other !== key && sameFile(key, other)),
  ];
}

function ownedKeys(entry: Entry, folder: string) {
  const partsPaths = [
    entryPartsPath(entry, folder),
    entry.oldPartsFile === false ? null : oldPartsPath(entry, folder),
  ].filter((path) => path !== null);
  return [...entry.detail.files.map(({ path }) => path), ...partsPaths].map((path) =>
    foldedPath(resolvePath(folder, path)),
  );
}

type KnownClaim = ReturnType<typeof claimOf>;

function claimOf(entry: Entry) {
  return {
    canonicalPath: entry.storageRoot?.canonicalPath,
    files: entry.detail.files,
    oldPartsFile: entry.oldPartsFile,
    otherClaim: entry.otherClaim,
    savePath: entry.detail.savePath,
  };
}

function sameClaim(before: KnownClaim, after: KnownClaim) {
  return (
    before.savePath === after.savePath &&
    before.canonicalPath === after.canonicalPath &&
    before.otherClaim === after.otherClaim &&
    before.oldPartsFile === after.oldPartsFile &&
    samePaths(before.files, after.files)
  );
}

function ownedName(path: string) {
  return foldedPath(normalize(path));
}

interface IndexedClaim extends StorageClaim {
  held: boolean;
}

function storageClaims({ detail, otherClaim, storageClaimed }: Entry): IndexedClaim[] {
  const claims = otherClaim ? [{ ...otherClaim, held: true }] : [];
  const paths = detail.files.map((file) => file.path);
  return [...claims, { held: storageClaimed, paths, savePath: detail.savePath }];
}

function samePaths(before: FileStats[], after: FileStats[]) {
  return (
    before === after ||
    (before.length === after.length &&
      before.every((file, index) => file.path === after[index]?.path))
  );
}

function sameRoot(before: StorageIdentity | null, after: StorageIdentity | null) {
  return (
    before === after ||
    (before?.dev === after?.dev &&
      before?.ino === after?.ino &&
      before?.exactIno === after?.exactIno &&
      before?.canonicalPath === after?.canonicalPath)
  );
}

interface IndexedEntry {
  claims: IndexedClaim[];
  files: FileStats[];
  order: number;
  otherClaim: StorageClaim | undefined;
  savePath: string;
  storageClaimed: boolean;
  storageRoot: StorageIdentity | null;
}

interface FileOwner {
  entry: Entry;
  file: number;
  held: boolean;
}

interface ClaimedFolder {
  entries: Set<Entry>;
  owners: Map<string, FileOwner[]>;
}

function ownershipIndex(state: EngineState) {
  const indexed = new Map<Entry, IndexedEntry>();
  const folders = new Map<string, ClaimedFolder>();
  let canonicalRoots: Map<string, StorageIdentity[]> | null = null;

  function remove(entry: Entry) {
    for (const claim of indexed.get(entry)?.claims ?? []) {
      const folder = folders.get(claim.savePath);
      if (!folder) {
        continue;
      }
      for (const path of claim.paths.map(ownedName)) {
        const remaining = folder.owners.get(path)?.filter((owner) => owner.entry !== entry);
        if (remaining?.length) {
          folder.owners.set(path, remaining);
        } else {
          folder.owners.delete(path);
        }
      }
      folder.entries.delete(entry);
      if (folder.entries.size === 0) {
        folders.delete(claim.savePath);
      }
    }
    indexed.delete(entry);
  }

  function insert(entry: Entry, order: number) {
    const claims = storageClaims(entry);
    for (const claim of claims) {
      const folder: ClaimedFolder = folders.get(claim.savePath) ?? {
        entries: new Set(),
        owners: new Map(),
      };
      folders.set(claim.savePath, folder);
      folder.entries.add(entry);
      for (const [file, path] of claim.paths.map(ownedName).entries()) {
        folder.owners.set(path, [
          ...(folder.owners.get(path) ?? []),
          { entry, file, held: claim.held },
        ]);
      }
    }
    indexed.set(entry, {
      claims,
      files: entry.detail.files,
      order,
      otherClaim: entry.otherClaim,
      savePath: entry.detail.savePath,
      storageClaimed: entry.storageClaimed,
      storageRoot: entry.storageRoot,
    });
  }

  function reconcileEntry(entry: Entry, order: number) {
    const known = indexed.get(entry);
    if (!(known && sameRoot(known.storageRoot, entry.storageRoot))) {
      canonicalRoots = null;
    }
    if (
      known &&
      known.savePath === entry.detail.savePath &&
      known.storageClaimed === entry.storageClaimed &&
      known.otherClaim === entry.otherClaim &&
      samePaths(known.files, entry.detail.files)
    ) {
      known.files = entry.detail.files;
      known.order = order;
      known.storageRoot = entry.storageRoot;
      return;
    }
    remove(entry);
    insert(entry, order);
  }

  function reconcile() {
    for (const [order, entry] of [...state.entries.values()].entries()) {
      reconcileEntry(entry, order);
    }
    if (indexed.size === state.entries.size) {
      return;
    }
    for (const entry of indexed.keys()) {
      if (state.entries.get(entry.detail.id) !== entry) {
        canonicalRoots = null;
        remove(entry);
      }
    }
  }

  function canonicalPathOf(root: StorageIdentity) {
    if (!canonicalRoots) {
      canonicalRoots = new Map();
      const listed = new Set<string>();
      for (const { storageRoot } of state.entries.values()) {
        if (storageRoot?.canonicalPath && !listed.has(identityKey(storageRoot))) {
          listed.add(identityKey(storageRoot));
          const number = `${storageRoot.dev}:${storageRoot.ino}`;
          canonicalRoots.set(number, [...(canonicalRoots.get(number) ?? []), storageRoot]);
        }
      }
    }
    const recorded = canonicalRoots
      .get(`${root.dev}:${root.ino}`)
      ?.find((candidate) => sameIdentity(candidate, root));
    return recorded?.canonicalPath ?? root.canonicalPath;
  }

  return {
    canonicalPathOf,
    folders,
    orderOf: (entry: Entry) => indexed.get(entry)?.order ?? 0,
    reconcile,
  };
}

interface LibraryEntry {
  claim: KnownClaim;
  keys: Set<string>;
  order: number;
  roots: Map<string, string | null>;
}

function libraryIndex(
  state: EngineState,
  roots: { reachable: (savePath: string) => string | null; reconcile: () => void },
) {
  const indexed = new Map<Entry, LibraryEntry>();
  const owners = new Map<string, Entry[]>();
  const names = new Map<string, Set<string>>();

  function remove(entry: Entry) {
    for (const key of indexed.get(entry)?.keys ?? []) {
      const remaining = (owners.get(key) ?? []).filter((owner) => owner !== entry);
      if (remaining.length) {
        owners.set(key, remaining);
        continue;
      }
      owners.delete(key);
      const name = foldedName(key);
      const keys = names.get(name);
      keys?.delete(key);
      if (keys?.size === 0) {
        names.delete(name);
      }
    }
    indexed.delete(entry);
  }

  function insert(entry: Entry, known: LibraryEntry, rootOf: (savePath: string) => string | null) {
    const { claim } = known;
    const own = (savePath: string, keysIn: (folder: string) => string[]) => {
      const root = rootOf(savePath);
      known.roots.set(savePath, root);
      const folder = root ?? savePath;
      for (const name of new Set([savePath, folder, claim.canonicalPath ?? folder])) {
        for (const key of keysIn(name)) {
          known.keys.add(key);
        }
      }
    };
    own(claim.savePath, (folder) => ownedKeys(entry, folder));
    if (claim.otherClaim) {
      const { paths, savePath } = claim.otherClaim;
      own(savePath, (folder) => paths.map((path) => foldedPath(resolvePath(folder, path))));
    }
    indexed.set(entry, known);
    for (const key of known.keys) {
      owners.set(key, [...(owners.get(key) ?? []), entry]);
      if (!caseInsensitive) {
        const name = foldedName(key);
        names.set(name, (names.get(name) ?? new Set()).add(key));
      }
    }
  }

  function refresh() {
    roots.reconcile();
    const reached = new Map<string, string | null>();
    const rootOf = (savePath: string) => {
      const known = reached.get(savePath);
      const root = known === undefined ? roots.reachable(savePath) : known;
      reached.set(savePath, root);
      return root;
    };
    for (const [order, entry] of [...state.entries.values()].entries()) {
      const claim = claimOf(entry);
      const known = indexed.get(entry);
      if (
        known &&
        sameClaim(known.claim, claim) &&
        known.roots.entries().every(([savePath, root]) => rootOf(savePath) === root)
      ) {
        known.claim = claim;
        known.order = order;
      } else {
        remove(entry);
        insert(entry, { claim, keys: new Set(), order, roots: new Map() }, rootOf);
      }
    }
    if (indexed.size === state.entries.size) {
      return;
    }
    for (const entry of indexed.keys()) {
      if (state.entries.get(entry.detail.id) !== entry) {
        remove(entry);
      }
    }
  }

  function ownerOf(key: string) {
    const entries = owners
      .get(key)
      ?.toSorted((a, b) => (indexed.get(a)?.order ?? 0) - (indexed.get(b)?.order ?? 0));
    return entries?.findLast((entry) => entry.storageClaimed) ?? entries?.[0];
  }

  return { names, ownerOf, refresh };
}

const unavailableStorageCodes = new Set(["ENOENT", "EACCES", "EPERM", "ENODEV", "EIO"]);

/** Physical file ownership keys shared by every torrent that claims its storage. */
export function storagePaths(ctx: EngineContext) {
  const { options, state } = ctx;
  const journals = new Map<string, { id: string; path: string }[]>();
  const { canonicalPathOf, folders: claimedFolders, orderOf, reconcile } = ownershipIndex(state);

  /** The last canonical root recorded for an unavailable save path. */
  function unavailableRoot(savePath: string, cause: unknown) {
    const recorded = (entry: Entry) =>
      entry.storageRoot !== null && resolvePath(entry.detail.savePath) === resolvePath(savePath);
    const root = (
      claimedFolders.get(savePath)?.entries.values().find(recorded) ??
      state.entries.values().find(recorded)
    )?.storageRoot;
    const canonical = root ? canonicalPathOf(root) : undefined;
    if (canonical) {
      return canonical;
    }
    if (missingPath(cause)) {
      return savePath;
    }
    return problem(409, {
      detail: "Restore access to the unavailable destination before checking file ownership.",
    });
  }

  /** The canonical root that ownership keys of one save path are resolved against. */
  function storageKeyRoot(savePath: string) {
    return Effect.runSync(
      Effect.try({
        catch: (cause) => cause,
        try: () =>
          canonicalPathOf(
            exactStats(statSync(savePath), () => statSync(savePath, { bigint: true })),
          ) ?? realpathSync.native(savePath),
      }).pipe(
        Effect.catchIf(
          (cause) => unavailableStorageCodes.has(errorCode(cause) ?? ""),
          (cause) => Effect.succeed(unavailableRoot(savePath, cause)),
        ),
      ),
    );
  }

  function reachableRoot(savePath: string) {
    const root = Effect.runSync(
      Effect.result(Effect.try({ catch: (cause) => cause, try: () => storageKeyRoot(savePath) })),
    );
    return Result.isFailure(root) || root.success instanceof ElysiaStatus ? null : root.success;
  }

  const library = libraryIndex(state, { reachable: reachableRoot, reconcile });

  function protectedRoot(savePath: string, entries: Set<Entry>, excluded: Set<Entry>) {
    const others = () => entries.values().filter((entry) => !excluded.has(entry));
    if (
      others().some(({ detail, storageClaimed }) => storageClaimed && detail.savePath === savePath)
    ) {
      return storageKeyRoot(savePath);
    }
    if (others().some(({ otherClaim }) => otherClaim?.savePath === savePath)) {
      return reachableRoot(savePath) ?? savePath;
    }
    return others().some(({ detail }) => detail.pieces !== 0) ? reachableRoot(savePath) : null;
  }

  function journalReservations(excluded: Set<Entry>) {
    const reserved = new Map<string, Entry>();
    const folders = new Map<string, string>();
    for (const { id, path } of [...journals.values()].flat()) {
      const entry = state.entries.get(id);
      if (entry && !excluded.has(entry)) {
        const folder = folders.get(dirname(path)) ?? canonicalFolder(dirname(path));
        folders.set(dirname(path), folder);
        reserved.set(foldedPath(path), entry);
        reserved.set(foldedPath(join(folder, basename(path))), entry);
      }
    }
    return reserved;
  }

  function reserveJournal(operationId: string, files: { id: string; path: string }[]) {
    journals.set(operationId, files);
  }

  function releaseJournal(operationId: string) {
    journals.delete(operationId);
  }

  async function adoptPartsFile(entry: Entry) {
    const folder = realFolder(entry);
    const old = oldPartsPath(entry, folder);
    const own = entryPartsPath(entry, folder);
    if (!(old && own && existsSync(old)) || existsSync(own)) {
      return false;
    }
    const { detail, hold, locating, moving } = entry;
    const adopted = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise({
          catch: (cause) => cause,
          try: async () => {
            if (!(await ownsPartsFile(old, detail.id))) {
              return true;
            }
            const unsettled = [...journals.values()].flat().some(({ id }) => id === detail.id);
            if (hold || locating || moving || unsettled || existsSync(own)) {
              return false;
            }
            renameSync(old, own);
            return true;
          },
        }),
      ),
    );
    if (Result.isFailure(adopted)) {
      logOperation("warn", {
        component: "storage",
        context: { path: old, torrentId: detail.id },
        dataDir: options.dataDir,
        error: adopted.failure,
        operation: "rename-parts-file",
      });
      return true;
    }
    return !adopted.success;
  }

  function storageReservations(excluded: Set<Entry>) {
    reconcile();
    const reservedByJournals = journalReservations(excluded);
    const observedRoots = new Map<string, ReturnType<typeof storageKeyRoot>>();
    const claimedRoots = new Map<string, { owners: ClaimedFolder["owners"]; root: string }[]>();
    const recordedOf = new Map<Entry, ReturnType<typeof recordedFiles>>();

    for (const [savePath, { entries, owners }] of claimedFolders) {
      const root = protectedRoot(savePath, entries, excluded);
      if (root instanceof ElysiaStatus) {
        return root;
      }
      if (root !== null) {
        observedRoots.set(savePath, root);
        const name = foldedPath(resolvePath(root));
        claimedRoots.set(name, [...(claimedRoots.get(name) ?? []), { owners, root }]);
      }
    }

    function key(savePath: string, filePath: string) {
      const root = observedRoots.get(savePath) ?? storageKeyRoot(savePath);
      observedRoots.set(savePath, root);
      return root instanceof ElysiaStatus ? root : resolvePath(root, filePath);
    }

    function evidenceOf({ entry, file, held }: FileOwner, root: string): FileEvidence {
      if (excluded.has(entry)) {
        return "none";
      }
      if (held) {
        return "verified";
      }
      const listed = entry.detail.files[file];
      if (!listed) {
        return "none";
      }
      const recorded = recordedOf.get(entry) ?? recordedFiles(entry);
      recordedOf.set(entry, recorded);
      return fileEvidence(entry, listed, recorded.get(listed.path), resolvePath(root, listed.path));
    }

    function ownerOf(path: string, accepted: (evidence: FileEvidence) => boolean) {
      const name = foldedPath(path);
      const candidates: { owner: FileOwner; root: string }[] = [];
      let folder = name;
      while (dirname(folder) !== folder) {
        folder = dirname(folder);
        for (const { owners, root } of claimedRoots.get(folder) ?? []) {
          for (const owner of owners.get(relative(folder, name)) ?? []) {
            candidates.push({ owner, root });
          }
        }
      }
      return candidates
        .sort((a, b) => orderOf(b.owner.entry) - orderOf(a.owner.entry))
        .find(({ owner, root }) => accepted(evidenceOf(owner, root)))?.owner.entry;
    }

    function get(path: string) {
      return (
        ownerOf(path, (evidence) => evidence === "verified" || evidence === "unreadable") ??
        reservedByJournals.get(foldedPath(path))
      );
    }

    function keys() {
      const claimed = [...claimedRoots].flatMap(([folder, claims]) =>
        claims.flatMap(({ owners, root }) =>
          [...owners].flatMap(([name, candidates]) =>
            candidates.some((candidate) => evidenceOf(candidate, root) !== "none")
              ? [resolvePath(folder, name)]
              : [],
          ),
        ),
      );
      return [...claimed, ...reservedByJournals.keys()];
    }

    return {
      get,
      has: (path) => get(path) !== undefined,
      key,
      keys,
      unconfirmed: (path) => ownerOf(path, (evidence) => evidence === "changed"),
    } satisfies StorageReservations;
  }

  function libraryFiles() {
    library.refresh();
    const get = (path: string) =>
      library.ownerOf(foldedPath(path)) ?? library.ownerOf(foldedPath(canonicalFile(path)));
    return { get, has: (path: string) => get(path) !== undefined };
  }

  function pathClaimed(path: string) {
    if (libraryFiles().has(path)) {
      return true;
    }
    const file = canonicalFile(path);
    return [...(library.names.get(foldedName(file)) ?? [])].some((key) =>
      sameDirectoryEntry(file, key),
    );
  }

  return {
    adoptPartsFile,
    claimed: pathClaimed,
    libraryFiles,
    releaseJournal,
    reserveJournal,
    storageReservations,
  };
}

export type StoragePaths = ReturnType<typeof storagePaths>;
