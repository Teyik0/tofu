import { mock } from "bun:test";
import type { BigIntStats, Stats } from "node:fs";
import fs from "node:fs";
import * as files from "node:fs/promises";
import { join, resolve } from "node:path";

import { instance } from "../../../src/api/lib/instance";

const { existsSync, readFileSync, realpathSync, writeFileSync } = fs;
const { lstatSync } = fs;
const { lstat, open, statfs } = files;
const hiddenFile = join(instance.dataDir, "hidden-dates.json");
const openedMarker = join(instance.dataDir, "engine-opened");

function canonical(path: string) {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function hiddenDates() {
  if (existsSync(openedMarker) || !existsSync(hiddenFile)) {
    return null;
  }
  return JSON.parse(readFileSync(hiddenFile, "utf8")) as Record<string, number>;
}

function hiddenDate(path: string) {
  const hidden = hiddenDates();
  if (!hidden) {
    return null;
  }
  const direct = hidden[path] ?? hidden[resolve(path)];
  if (direct !== undefined) {
    return direct;
  }
  const target = canonical(path);
  for (const [key, value] of Object.entries(hidden)) {
    if (canonical(key) === target) {
      return value;
    }
  }
  return null;
}

function reveal(path: string) {
  if (!existsSync(hiddenFile)) {
    return;
  }
  const hidden = JSON.parse(readFileSync(hiddenFile, "utf8")) as Record<string, number>;
  const target = canonical(path);
  let changed = false;
  for (const key of Object.keys(hidden)) {
    if (canonical(key) === target) {
      delete hidden[key];
      changed = true;
    }
  }
  if (changed) {
    writeFileSync(hiddenFile, JSON.stringify(hidden));
  }
}

function applyHidden<T extends Stats | BigIntStats>(stats: T, path: string): T {
  const hidden = hiddenDate(path);
  if (hidden === null || !stats.isFile()) {
    return stats;
  }
  const fields = stats as unknown as Record<string, unknown>;
  if (typeof fields.mtimeMs === "bigint") {
    fields.mtimeMs = BigInt(Math.trunc(hidden));
    if (typeof fields.mtimeNs === "bigint") {
      fields.mtimeNs = BigInt(Math.trunc(hidden * 1_000_000));
    }
  } else if (typeof fields.mtimeMs === "number") {
    fields.mtimeMs = hidden;
  }
  if (fields.mtime instanceof Date) {
    fields.mtime = new Date(Math.trunc(hidden));
  }
  return stats;
}

function lstatSyncHidden(...args: Parameters<typeof lstatSync>) {
  const stats = lstatSync(...args) as Stats | BigIntStats | undefined;
  return stats ? applyHidden(stats, String(args[0])) : stats;
}

async function lstatHidden(...args: Parameters<typeof lstat>) {
  const stats = (await lstat(...args)) as Stats | BigIntStats;
  return applyHidden(stats, String(args[0]));
}

async function openHidden(...args: Parameters<typeof open>) {
  const path = String(args[0]);
  if (path.includes("Refused")) {
    throw Object.assign(new Error(`EACCES: permission denied, open '${path}'`), { code: "EACCES" });
  }
  const file = await open(...args);
  reveal(path);
  return file;
}

async function statfsHidden(...args: Parameters<typeof statfs>) {
  const volume = await statfs(...args);
  const type = typeof volume.type === "bigint" ? 0xfe_53_4d_42n : 0xfe_53_4d_42;
  return { ...volume, type } as typeof volume;
}

mock.module("node:fs", () => {
  const hidden = { ...fs, lstatSync: lstatSyncHidden };
  return { ...hidden, default: hidden };
});

mock.module("node:fs/promises", () => {
  const hidden = { ...files, lstat: lstatHidden, open: openHidden, statfs: statfsHidden };
  return { ...hidden, default: hidden };
});
