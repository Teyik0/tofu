import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";

import { create_engine } from "@zigtorrent/sdk";
import { ManagedRuntime } from "effect";

import { databasePath } from "../../../drizzle.config";
import { Database as ApplicationDatabase, databaseLayer } from "../../../src/api/lib/db";
import { automationReleases } from "../../../src/db/schema";

// Discovery restores this cache only after acquiring the database and torrent session.
const seedRuntime = ManagedRuntime.make(databaseLayer);
const db = await seedRuntime.runPromise(ApplicationDatabase);
db.insert(automationReleases).values({ id: "failed-startup", value: "{" }).run();
await seedRuntime.dispose();

const close = spyOn(Database.prototype, "close");
using cleanup = new DisposableStack();
cleanup.defer(() => close.mockRestore());

// Import failure must release resources without relying on process termination.
const [startup] = await Promise.allSettled([import("../../../src/server")]);
assert.equal(startup?.status, "rejected");
if (startup.status === "rejected") {
  const diagnostic = inspect(startup.reason, { depth: null });
  assert.match(diagnostic, /SchemaError/u);
  assert.match(diagnostic, /JSON|Parse/iu);
  console.error(diagnostic);
}

const database = close.mock.contexts.find(
  (connection): connection is Database =>
    connection instanceof Database && connection.filename === databasePath,
);
assert.ok(database, "Startup must acquire and close the application database");
assert.throws(() => database.query("SELECT 1").get());
// The process allows one engine at a time, so reopening proves the failed startup closed it.
const reopened = await create_engine();
assert.equal(reopened.error, null, "Startup must close the acquired torrent engine");
await reopened.data?.close();
console.log("Failed startup released the database and torrent session");
