import ffi from "bun:ffi";
import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import files, { existsSync, readFileSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { instance } from "../../../src/api/lib/instance";
import type { CommitDurability, MoveControl } from "../interrupted-move";

const controlPath = join(instance.dataDir, "move-control");

function requested(control: MoveControl) {
  return existsSync(controlPath) && readFileSync(controlPath, "utf8").split(" ").includes(control);
}

const isStaged = (path: unknown) => String(path).includes(".tofu-move-");
const { link, realpath, rename, rm, rmdir } = fs;
const { createReadStream } = files;
const { dlopen } = ffi;
const fullSyncCommand = 51;
let driveFlushed = false;
let digests = 0;

const now = Date.now.bind(Date);
let clockOffset = 0;
setInterval(() => {
  const clock = join(instance.dataDir, "clock");
  clockOffset = existsSync(clock) ? Number(readFileSync(clock, "utf8")) : 0;
}, 100).unref();
Date.now = () => now() + clockOffset;

function heldStream(...args: Parameters<typeof createReadStream>) {
  const held: { stream?: Readable } = {};
  const wait = async (control: MoveControl) => {
    if (requested(control)) {
      digests += 1;
      writeFileSync(join(instance.dataDir, "digests"), String(digests));
    }
    while (requested(control) && !held.stream?.destroyed) {
      // biome-ignore lint/performance/noAwaitInLoops: The digest waits until the test lets it continue.
      await Bun.sleep(20);
    }
  };
  held.stream = Readable.from(
    (async function* waiting() {
      await wait("digest");
      if (!held.stream?.destroyed) {
        yield* createReadStream(...args);
        await wait("compared");
      }
    })(),
  );
  return held.stream;
}

mock.module("node:fs", () => {
  const controlled = {
    ...files,
    createReadStream: (...args: Parameters<typeof createReadStream>) =>
      requested("digest") || requested("compared")
        ? heldStream(...args)
        : createReadStream(...args),
  };
  return { ...controlled, default: controlled };
});

mock.module("bun:ffi", () => {
  const observed = {
    ...ffi,
    dlopen: (...args: Parameters<typeof dlopen>) => {
      const library = dlopen(...args);
      const { fcntl } = library.symbols;
      if (typeof fcntl !== "function") {
        return library;
      }
      return {
        ...library,
        symbols: {
          ...library.symbols,
          fcntl: (descriptor: number, command: number) => {
            const result = Reflect.apply(fcntl, library.symbols, [descriptor, command]);
            driveFlushed ||= command === fullSyncCommand && result === 0;
            return result;
          },
        },
      };
    },
  };
  return { ...observed, default: observed };
});

mock.module("node:fs/promises", () => {
  const controlled = {
    ...fs,
    link: async (...args: Parameters<typeof link>) => {
      while (isStaged(args[1]) && requested("hold")) {
        // biome-ignore lint/performance/noAwaitInLoops: The move waits until the test lets it continue.
        await Bun.sleep(20);
      }
      if (args.some(isStaged) && requested("copy")) {
        throw Object.assign(new Error("This drive has no hard links"), { code: "EPERM" });
      }
      return await link(...args);
    },
    realpath: async (path: string) => {
      while (requested("inspect")) {
        // biome-ignore lint/performance/noAwaitInLoops: The storage check waits until the test lets it continue.
        await Bun.sleep(20);
      }
      return await realpath(path);
    },
    rename: async (...args: Parameters<typeof rename>) => {
      if (isStaged(args[0]) && requested("reserved")) {
        process.exit(0);
      }
      return await rename(...args);
    },
    rm: async (...args: Parameters<typeof rm>) => {
      if (!isStaged(args[0])) {
        writeFileSync(
          join(instance.dataDir, "flushed-before-deletion"),
          JSON.stringify(driveFlushed),
        );
      }
      await rm(...args);
    },
    rmdir: async (...args: Parameters<typeof rmdir>) => {
      await rmdir(...args);
      if (requested("prune")) {
        process.exit(0);
      }
    },
  };
  return { ...controlled, default: controlled };
});

Database.prototype.transaction = new Proxy(Database.prototype.transaction, {
  apply(target, database: Database, args) {
    args[0] = new Proxy(args[0], {
      apply(run, receiver, values) {
        const result = Reflect.apply(run, receiver, values);
        const committing = () =>
          database
            .query(
              "SELECT 1 FROM operation_receipts WHERE kind = 'move' AND status = 'pending' AND json_extract(result, '$.committed')",
            )
            .get() !== null;
        if (committing()) {
          const setting = database.query<{ fullfsync: number }, []>("PRAGMA fullfsync").get();
          const mode = database.query<{ synchronous: number }, []>("PRAGMA synchronous").get();
          const durability: CommitDurability = {
            database: setting?.fullfsync ?? 0,
            synchronous: mode?.synchronous ?? 0,
            drive: driveFlushed,
          };
          writeFileSync(join(instance.dataDir, "commit-durability"), JSON.stringify(durability));
        }
        if (requested("before-commit") && committing()) {
          process.exit(0);
        }
        if (requested("after-commit") && committing()) {
          queueMicrotask(() => process.exit(0));
        }
        return result;
      },
    });
    return Reflect.apply(target, database, args);
  },
});
