import { mock } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import * as files from "node:fs/promises";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";

const { lstat, open, statfs, utimes } = files;
const datedFiles = join(instance.dataDir, "dated-files");
const datedByShare = new Set(
  existsSync(datedFiles) ? readFileSync(datedFiles, "utf8").split("\n") : [],
);
const seen = new Set<string>();
const stuck = new Set<files.FileHandle>();
const failedFirstSyncs = join(instance.dataDir, "failed-first-syncs");
const failedFirstSync = new Set(
  existsSync(failedFirstSyncs) ? readFileSync(failedFirstSyncs, "utf8").split("\n") : [],
);

async function dateByShare(path: string) {
  if (!(datedByShare.has(path) || path.includes("NormalDisk"))) {
    datedByShare.add(path);
    appendFileSync(datedFiles, `${path}\n`);
    const seconds = Math.floor(Date.now() / 1000);
    await Promise.allSettled([utimes(path, seconds, seconds)]);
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
  async statfs(...args: Parameters<typeof statfs>) {
    const volume = await statfs(...args);
    return String(args[0]).includes("NormalDisk") ? volume : { ...volume, type: 0xfe_53_4d_42n };
  },
  async open(...args: Parameters<typeof open>) {
    const file = await open(...args);
    const path = String(args[0]);
    const { sync } = file;
    file.sync = async () => {
      appendFileSync(join(instance.dataDir, "started-flushes"), `${path}\n`);
      if (path.includes("Stuck")) {
        stuck.add(file);
        await new Promise(() => undefined);
      }
      if (path.includes("Unwritten") && !failedFirstSync.has(path)) {
        failedFirstSync.add(path);
        appendFileSync(failedFirstSyncs, `${path}\n`);
        await dateByShare(path);
        await Bun.sleep(5000);
        throw Object.assign(new Error("The share could not write the file"), { code: "EIO" });
      }
      await Bun.sleep(5000);
      await sync.call(file);
      await dateByShare(path);
      appendFileSync(join(instance.dataDir, "ended-flushes"), `${path}\n`);
    };
    return file;
  },
}));
