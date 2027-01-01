import { mock } from "bun:test";
import type { BigIntStats, Stats } from "node:fs";
import fs from "node:fs";
import * as files from "node:fs/promises";

const { lstatSync } = fs;
const { lstat, open } = files;
const ageMs = 3_600_000;

function refusal(path: string) {
  const code = path.endsWith("Broken.mkv") ? "EIO" : "EPERM";
  return Object.assign(new Error(`${code}: refused, '${path}'`), { code });
}

function aged<T extends Stats | BigIntStats>(stats: T, path: string) {
  if (path.endsWith("Fresh.mkv") || !path.endsWith(".mkv") || typeof stats.mtimeMs === "bigint") {
    return stats;
  }
  const dates = stats as Stats;
  dates.birthtimeMs -= ageMs;
  dates.ctimeMs -= ageMs;
  dates.mtimeMs -= ageMs;
  return stats;
}

function lstatSyncAged(...args: Parameters<typeof lstatSync>) {
  const stats = lstatSync(...args) as Stats | BigIntStats | undefined;
  return stats && aged(stats, String(args[0]));
}

async function lstatAged(...args: Parameters<typeof lstat>) {
  return aged((await lstat(...args)) as Stats | BigIntStats, String(args[0]));
}

async function openReadOnly(...args: Parameters<typeof open>) {
  const path = String(args[0]);
  if (path.endsWith("Locked.mkv") || (path.endsWith(".mkv") && args[1] === "r+")) {
    throw refusal(path);
  }
  const file = await open(...args);
  if (path.endsWith(".mkv")) {
    file.sync = () => Promise.reject(refusal(path));
  }
  return file;
}

mock.module("node:fs", () => {
  const changed = { ...fs, lstatSync: lstatSyncAged };
  return { ...changed, default: changed };
});

mock.module("node:fs/promises", () => {
  const changed = { ...files, lstat: lstatAged, open: openReadOnly };
  return { ...changed, default: changed };
});
