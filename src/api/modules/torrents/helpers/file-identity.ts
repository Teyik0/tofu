import type { BigIntStats, Stats } from "node:fs";
import { lstatSync, statfsSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { lstat, stat } from "node:fs/promises";

export interface FileNumber {
  exactIno?: string;
  ino: number;
}

export interface FileIdentity extends FileNumber {
  dev: number;
}

export type ExactStats = Stats & { exactIno?: string };

export interface RecordedIdentity extends FileIdentity {
  birthtimeMs?: number;
  mtimeMs?: number;
  size?: number;
}

const rounded = ({ ino }: FileNumber) => !Number.isSafeInteger(ino);

const withNumber = (stats: Stats, { ino }: BigIntStats): ExactStats =>
  Object.assign(stats, { exactIno: String(ino) });

export function exactStats(stats: Stats, read: () => BigIntStats): ExactStats {
  return rounded(stats) ? withNumber(stats, read()) : stats;
}

export function exactLstatSync(path: string): ExactStats | undefined {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  return stats && exactStats(stats, () => lstatSync(path, { bigint: true }));
}

export async function exactLstat(path: string): Promise<ExactStats> {
  const stats = await lstat(path);
  return rounded(stats) ? withNumber(stats, await lstat(path, { bigint: true })) : stats;
}

export async function exactStat(path: string): Promise<ExactStats> {
  const stats = await stat(path);
  return rounded(stats) ? withNumber(stats, await stat(path, { bigint: true })) : stats;
}

export async function exactHandleStat(handle: FileHandle): Promise<ExactStats> {
  const stats = await handle.stat();
  return rounded(stats) ? withNumber(stats, await handle.stat({ bigint: true })) : stats;
}

export function fileNumber({ exactIno, ino }: FileNumber): FileNumber {
  return exactIno === undefined ? { ino } : { exactIno, ino };
}

export function fileIdentity(file: FileIdentity): FileIdentity {
  return { dev: file.dev, ...fileNumber(file) };
}

const exactNumber = (file: FileNumber) =>
  file.exactIno ?? (rounded(file) ? undefined : String(file.ino));

export function sameNumber(one: FileNumber, other: FileNumber) {
  if (one.ino !== other.ino) {
    return false;
  }
  const [first, second] = [exactNumber(one), exactNumber(other)];
  return !(first && second) || first === second;
}

export function sameIdentity(one: FileIdentity, other: FileIdentity) {
  return one.dev === other.dev && sameNumber(one, other);
}

export function identityKey(file: FileIdentity) {
  return `${file.dev}:${file.exactIno ?? file.ino}`;
}

const fatVolumes = new Set([0x4d_44, 0x20_11_ba_b0]);
const temporaryNumbers = 2 ** 63;

export function keepsNumber(path: string, { ino }: FileNumber) {
  if (process.platform === "linux") {
    return !fatVolumes.has(statfsSync(path).type);
  }
  return process.platform !== "darwin" || (ino >= 0 && ino < temporaryNumbers);
}

export function withCurrentNumber<Recorded extends RecordedIdentity>(
  recorded: Recorded,
  stored: RecordedIdentity,
  path: string,
): Recorded {
  const unchanged = recorded.birthtimeMs
    ? recorded.birthtimeMs === stored.birthtimeMs
    : recorded.mtimeMs !== undefined &&
      recorded.mtimeMs === stored.mtimeMs &&
      recorded.size === stored.size;
  const numbered = sameNumber(recorded, stored) && (unchanged || !recorded.birthtimeMs);
  if (numbered || keepsNumber(path, recorded)) {
    return recorded;
  }
  const current = unchanged ? fileNumber(stored) : { ino: Number.NaN };
  return { ...recorded, exactIno: undefined, ...current };
}
