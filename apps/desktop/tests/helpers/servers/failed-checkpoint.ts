import { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { DrizzleQueryError } from "drizzle-orm";

const directory = process.env.TOFU_TEST_WORKER_FIXTURE;
if (!directory) {
  throw new Error("The SQLite failure fixture requires its control directory");
}
const original = Database.prototype.transaction;
// Inject disk exhaustion only at the SQLite transaction boundary in the real worker.
Database.prototype.transaction = new Proxy(original, {
  apply(target, receiver, args) {
    args[0] = new Proxy(args[0], {
      apply(commit, database, values) {
        const result = Reflect.apply(commit, database, values);
        if (existsSync(join(directory, "sqlite-full"))) {
          const error = Object.assign(new Error("database or disk is full"), {
            code: "SQLITE_FULL",
          });
          throw readFileSync(join(directory, "sqlite-full"), "utf8") === "wrapped"
            ? new DrizzleQueryError("INSERT INTO torrents", undefined, error)
            : error;
        }
        return result;
      },
    });
    return Reflect.apply(target, receiver, args);
  },
});
