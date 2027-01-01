import "@teyik0/furin/server-only";
import { existsSync } from "node:fs";
import { chmod, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";

import { migrateSqliteSync } from "@teyik0/furin/sync/sqlite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { Context, Duration, Effect, Layer } from "effect";

import { databasePath } from "../../../drizzle.config";
import { furinSyncSchema } from "../../db/furin.schema";
import { schema } from "../../db/schema";
import { logOperation } from "./logger.plugin";

export type DatabaseInstance = ReturnType<typeof drizzle>;
export type DatabaseTransaction = Parameters<Parameters<DatabaseInstance["transaction"]>[0]>[0];
export type DatabaseConnection = DatabaseInstance | DatabaseTransaction;

export function durableTransaction(
  db: DatabaseInstance,
  commit: (transaction: DatabaseTransaction) => void,
) {
  using restored = new DisposableStack();
  db.run(sql`PRAGMA synchronous = FULL`);
  restored.defer(() => db.run(sql`PRAGMA synchronous = NORMAL`));
  restored.defer(() => db.run(sql`PRAGMA fullfsync = OFF`));
  db.run(sql`PRAGMA fullfsync = ON`);
  db.transaction(commit);
}

let flushing = Promise.resolve();
let flushedChanges = 0;

async function flush({ $client }: DatabaseInstance, previous: Promise<void>) {
  await Promise.allSettled([previous]);
  const changes =
    $client.query<{ changes: number }, []>("SELECT total_changes() AS changes").get()?.changes ?? 0;
  if (changes === flushedChanges) {
    return;
  }
  await using log = await open(`${databasePath}-wal`, "r+");
  await log.sync();
  flushedChanges = changes;
}

export function settled(db: DatabaseInstance) {
  flushing = flush(db, flushing);
  return flushing;
}

export const settledOrLogged = (db: DatabaseInstance) =>
  Effect.tryPromise(() => settled(db)).pipe(
    Effect.tapError((error) =>
      Effect.sync(() => logOperation("warn", { component: "database", error, operation: "flush" })),
    ),
    Effect.isSuccess,
  );

const keepPrivate = Effect.tryPromise(async () => {
  const created = await open(databasePath, "a", 0o600);
  await created.close();
  const files = ["", "-wal", "-shm"].map((suffix) => `${databasePath}${suffix}`);
  await Promise.all(files.filter(existsSync).map((file) => chmod(file, 0o600)));
});

export class Database extends Context.Service<Database, DatabaseInstance>()("tofu/database") {}

export const databaseLayer = Layer.effect(
  Database,
  Effect.gen(function* () {
    yield* Effect.tryPromise(() => mkdir(dirname(databasePath), { recursive: true }));
    yield* keepPrivate.pipe(
      Effect.catch((error) =>
        Effect.sync(() =>
          logOperation("warn", { component: "database", error, operation: "keep-private" }),
        ),
      ),
    );

    const db = yield* Effect.acquireRelease(
      Effect.try(() => drizzle(databasePath)),
      (connection) =>
        Effect.promise(async () => {
          await Promise.allSettled([flushing]);
          flushedChanges = 0;
          connection.$client.close();
        }),
    );

    yield* Effect.try(() => {
      db.run(sql`PRAGMA busy_timeout = 5000`);
      db.run(sql`PRAGMA journal_mode = WAL`);
      db.run(sql`PRAGMA synchronous = NORMAL`);
      db.run(sql`PRAGMA checkpoint_fullfsync = ON`);
      db.run(sql`PRAGMA wal_checkpoint(FULL)`);
      const bundledMigrations = join(import.meta.dir, "drizzle");
      migrate(db, {
        migrationsFolder: existsSync(bundledMigrations)
          ? bundledMigrations
          : join(import.meta.dir, "../../db/drizzle"),
      });
      migrateSqliteSync(db.$client);

      for (const table of Object.values(schema)) {
        db.select().from(table).limit(0).all();
      }
      for (const table of Object.values(furinSyncSchema)) {
        db.select({ namespace: table.namespace }).from(table).limit(0).all();
      }
    });
    yield* settledOrLogged(db).pipe(
      Effect.timed,
      Effect.flatMap(([took]) =>
        Effect.sleep(
          Duration.clamp(Duration.times(took, 10), {
            maximum: Duration.seconds(10),
            minimum: Duration.seconds(1),
          }),
        ),
      ),
      Effect.forever,
      Effect.forkScoped,
    );

    return db;
  }),
);
