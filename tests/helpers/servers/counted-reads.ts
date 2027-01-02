import { mock } from "bun:test";
import fs from "node:fs";
import * as files from "node:fs/promises";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";

const { appendFileSync } = fs;
const { open } = files;
const log = join(instance.dataDir, "read-opens");

async function openCounted(...args: Parameters<typeof open>) {
  if (args[1] === "r") {
    appendFileSync(log, `${String(args[0])}\n`);
  }
  return await open(...args);
}

mock.module("node:fs/promises", () => {
  const counted = { ...files, open: openCounted };
  return { ...counted, default: counted };
});
