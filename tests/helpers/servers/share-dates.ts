import { mock } from "bun:test";
import * as files from "node:fs/promises";

const { lstat, open, utimes } = files;
const datedByShare = new Set<string>();
const seen = new Set<string>();

async function dateByShare(path: string) {
  if (!datedByShare.has(path)) {
    datedByShare.add(path);
    const seconds = Math.floor(Date.now() / 1000);
    await utimes(path, seconds, seconds);
  }
}

mock.module("node:fs/promises", () => ({
  ...files,
  async lstat(...args: Parameters<typeof lstat>) {
    const stored = await lstat(...args);
    const path = String(args[0]);
    if (stored.isFile() && stored.blocks > 0 && !seen.has(path)) {
      seen.add(path);
      setTimeout(() => void dateByShare(path), 3000);
    }
    return stored;
  },
  async open(...args: Parameters<typeof open>) {
    const file = await open(...args);
    const path = String(args[0]);
    const { sync } = file;
    file.sync = async () => {
      await sync.call(file);
      await dateByShare(path);
    };
    return file;
  },
}));
