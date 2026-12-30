import { mock } from "bun:test";
import * as files from "node:fs/promises";

const { open, utimes } = files;
const datedByShare = new Set<string>();

mock.module("node:fs/promises", () => ({
  ...files,
  async open(...args: Parameters<typeof open>) {
    const file = await open(...args);
    const path = String(args[0]);
    const { sync } = file;
    file.sync = async () => {
      await sync.call(file);
      if (!datedByShare.has(path)) {
        datedByShare.add(path);
        const seconds = Math.floor(Date.now() / 1000);
        await utimes(path, seconds, seconds);
      }
    };
    return file;
  },
}));
