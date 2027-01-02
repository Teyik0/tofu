import { mock } from "bun:test";
import fs from "node:fs";
import type { BigIntStats, PathLike, Stats, TimeLike } from "node:fs";
import * as files from "node:fs/promises";

const clockAheadMs = 300_000;
const clockAheadNs = BigInt(clockAheadMs) * 1_000_000n;
const msFields = ["atimeMs", "mtimeMs", "ctimeMs", "birthtimeMs"];
const nsFields = ["atimeNs", "mtimeNs", "ctimeNs", "birthtimeNs"];
const dateFields = ["atime", "mtime", "ctime", "birthtime"];

const { fstatSync, lstatSync, statSync } = fs;
const { lstat, open, stat, statfs, utimes } = files;

function shiftStats<T extends Stats | BigIntStats>(stats: T): T {
  const fields = stats as unknown as Record<string, unknown>;
  for (const field of msFields) {
    const value = fields[field];
    if (typeof value === "bigint") {
      fields[field] = value + BigInt(clockAheadMs);
    } else if (typeof value === "number") {
      fields[field] = value + clockAheadMs;
    }
  }
  for (const field of nsFields) {
    const value = fields[field];
    if (typeof value === "bigint") {
      fields[field] = value + clockAheadNs;
    }
  }
  for (const field of dateFields) {
    const value = fields[field];
    if (value instanceof Date) {
      fields[field] = new Date(value.getTime() + clockAheadMs);
    }
  }
  return stats;
}

function shiftOptional(stats: Stats | BigIntStats | undefined) {
  return stats ? shiftStats(stats) : undefined;
}

function lstatSyncShifted(...args: Parameters<typeof lstatSync>) {
  return shiftOptional(lstatSync(...args) as Stats | BigIntStats | undefined);
}

function statSyncShifted(...args: Parameters<typeof statSync>) {
  return shiftOptional(statSync(...args) as Stats | BigIntStats | undefined);
}

function fstatSyncShifted(...args: Parameters<typeof fstatSync>) {
  return shiftStats(fstatSync(...args) as Stats | BigIntStats);
}

async function lstatShifted(...args: Parameters<typeof lstat>) {
  const stats = await lstat(...args);
  return shiftStats(stats as Stats | BigIntStats);
}

async function statShifted(...args: Parameters<typeof stat>) {
  const stats = await stat(...args);
  return shiftStats(stats as Stats | BigIntStats);
}

async function openShifted(...args: Parameters<typeof open>) {
  const file = await open(...args);
  const statFile = file.stat.bind(file);
  file.stat = (async (...statArgs: Parameters<typeof statFile>) =>
    shiftStats((await statFile(...statArgs)) as Stats | BigIntStats)) as typeof file.stat;
  return file;
}

function shiftBack(time: TimeLike): TimeLike {
  if (time instanceof Date) {
    return new Date(time.getTime() - clockAheadMs);
  }
  if (typeof time === "number") {
    return time - clockAheadMs / 1000;
  }
  return time;
}

function utimesShifted(path: PathLike, atime: TimeLike, mtime: TimeLike) {
  return utimes(path, shiftBack(atime), shiftBack(mtime));
}

async function statfsShifted(...args: Parameters<typeof statfs>) {
  const volume = await statfs(...args);
  const type = typeof volume.type === "bigint" ? 0xfe_53_4d_42n : 0xfe_53_4d_42;
  return { ...volume, type } as typeof volume;
}

mock.module("node:fs", () => {
  const shifted = {
    ...fs,
    fstatSync: fstatSyncShifted,
    lstatSync: lstatSyncShifted,
    statSync: statSyncShifted,
  };
  return { ...shifted, default: shifted };
});

mock.module("node:fs/promises", () => {
  const shifted = {
    ...files,
    lstat: lstatShifted,
    open: openShifted,
    stat: statShifted,
    statfs: statfsShifted,
    utimes: utimesShifted,
  };
  return { ...shifted, default: shifted };
});
