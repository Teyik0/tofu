import { mock } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import * as files from "node:fs/promises";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";

const { lstat, open, statfs, utimes } = files;
const seen = new Set<bigint | number>();
const failedFirstSyncs = join(instance.dataDir, "failed-first-syncs");
const failedFirstSync = new Set(
  existsSync(failedFirstSyncs) ? readFileSync(failedFirstSyncs, "utf8").split("\n") : [],
);

async function dateByShare(path: string, number: bigint | number) {
  const dated = join(instance.dataDir, `dated-${number}`);
  if (!(existsSync(dated) || path.includes("NormalDisk"))) {
    writeFileSync(dated, "");
    const seconds = Math.floor(Date.now() / 1000);
    await Promise.allSettled([utimes(path, seconds, seconds)]);
  }
}

mock.module("node:fs/promises", () => ({
  ...files,
  async lstat(...args: Parameters<typeof lstat>) {
    const stored = await lstat(...args);
    const path = String(args[0]);
    while (path.includes("Stuck") && existsSync(join(instance.dataDir, "held-reads"))) {
      writeFileSync(join(instance.dataDir, "waiting-reads"), path);
      // biome-ignore lint/performance/noAwaitInLoops: The test decides when a stuck read ends.
      await Bun.sleep(100);
    }
    if (stored.isFile() && stored.blocks > 0 && !seen.has(stored.ino)) {
      seen.add(stored.ino);
      setTimeout(() => void dateByShare(path, stored.ino), 3000);
    }
    return stored;
  },
  async statfs(...args: Parameters<typeof statfs>) {
    const volume = await statfs(...args);
    return String(args[0]).includes("NormalDisk") ? volume : { ...volume, type: 0xfe_53_4d_42n };
  },
  async open(...args: Parameters<typeof open>) {
    const file = await open(...args);
    const path = String(args[0]);
    if (path.startsWith(instance.dataDir)) {
      return file;
    }
    const { sync } = file;
    file.sync = async () => {
      appendFileSync(join(instance.dataDir, "started-flushes"), `${path}\n`);
      while (path.includes("Stuck") && !existsSync(join(instance.dataDir, "released-flushes"))) {
        // biome-ignore lint/performance/noAwaitInLoops: The test decides when a stuck flush ends.
        await Bun.sleep(100);
      }
      if (path.includes("Unwritten") && !failedFirstSync.has(path)) {
        failedFirstSync.add(path);
        appendFileSync(failedFirstSyncs, `${path}\n`);
        await dateByShare(path, (await file.stat()).ino);
        await Bun.sleep(5000);
        throw Object.assign(new Error("The share could not write the file"), { code: "EIO" });
      }
      await Bun.sleep(5000);
      await sync.call(file);
      await dateByShare(path, (await file.stat()).ino);
      appendFileSync(join(instance.dataDir, "ended-flushes"), `${path}\n`);
    };
    return file;
  },
}));
