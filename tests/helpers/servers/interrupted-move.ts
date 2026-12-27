import { Database } from "bun:sqlite";
import { mock } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";
import type { MoveControl } from "../interrupted-move";

const controlPath = join(instance.dataDir, "move-control");

function requested(control: MoveControl) {
  return existsSync(controlPath) && readFileSync(controlPath, "utf8").split(" ").includes(control);
}

const isStaged = (path: unknown) => String(path).includes(".tofu-move-");
const { link, rename } = fs;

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
    rename: async (...args: Parameters<typeof rename>) => {
      if (isStaged(args[0]) && requested("reserved")) {
        process.exit(0);
      }
      return await rename(...args);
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
