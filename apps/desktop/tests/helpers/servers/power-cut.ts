import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import fs from "node:fs/promises";
import { dirname, join } from "node:path";

import { databasePath } from "../../../drizzle.config";
import { instance } from "../../../src/api/lib/instance";
import type { FatalStep } from "../power-cut";
import { databaseFiles } from "../power-cut";

const { chmod, link, open, rm, unlink } = fs;
const synced = join(instance.dataDir, "synced");
const next = join(instance.dataDir, "syncing");
const fatalStep = join(instance.dataDir, "fatal-step");
let syncs = 0;
mkdirSync(synced, { recursive: true });
mkdirSync(next, { recursive: true });

const withoutLog = process.env.TOFU_TEST_JOURNAL === "delete";

function copyDatabase(folder: string) {
  for (const name of databaseFiles) {
    const file = join(dirname(databasePath), name);
    if (!withoutLog || existsSync(file)) {
      copyFileSync(file, join(folder, name));
    }
  }
}

export function rememberStartup() {
  copyDatabase(synced);
  writeFileSync(join(instance.dataDir, "syncs"), String(syncs));
}

let reached = 0;

function diesAt(step: FatalStep) {
  const [fatal, times] = existsSync(fatalStep) ? readFileSync(fatalStep, "utf8").split(" ") : [];
  if (fatal !== step) {
    return;
  }
  reached += 1;
  if (reached === Number(times)) {
    process.kill(process.pid, "SIGKILL");
  }
}

Database.prototype.query = new Proxy(Database.prototype.query, {
  apply(target, database, args) {
    const [statement] = args;
    return Reflect.apply(target, database, [
      withoutLog ? statement.replace("journal_mode = WAL", "journal_mode = DELETE") : statement,
    ]);
  },
});

mock.module("node:fs/promises", () => {
  const controlled = {
    ...fs,
    chmod: async (...args: Parameters<typeof chmod>) => {
      await chmod(...args);
      diesAt("chmod");
    },
    link: async (...args: Parameters<typeof link>) => {
      await link(...args);
      diesAt("link");
    },
    open: async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      if (args[0] !== `${databasePath}-wal`) {
        return handle;
      }
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if (existsSync(join(instance.dataDir, "broken-disk"))) {
          throw Object.assign(new Error("The disk does not answer"), { code: "EIO" });
        }
        copyDatabase(next);
        while (existsSync(join(instance.dataDir, "held-disk"))) {
          // biome-ignore lint/performance/noAwaitInLoops: The disk answers when the test lets it.
          await Bun.sleep(20);
        }
        await sync();
        for (const name of databaseFiles) {
          renameSync(join(next, name), join(synced, name));
        }
        syncs += 1;
        writeFileSync(join(instance.dataDir, "syncs"), String(syncs));
      };
      return handle;
    },
    rm: async (...args: Parameters<typeof rm>) => {
      diesAt("rm");
      await rm(...args);
    },
    unlink: async (...args: Parameters<typeof unlink>) => {
      diesAt("unlink");
      await unlink(...args);
    },
  };
  return { ...controlled, default: controlled };
});
