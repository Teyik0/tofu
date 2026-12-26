import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { Layer, ManagedRuntime } from "effect";

import { databaseLayer } from "../../../src/api/lib/db";
import { waitFor } from "../poll";

const directory = process.env.FURIN_APP_DATA_DIR;
assert.ok(directory, "The startup fixture requires its data directory");
const started = join(directory, "listener-started");
process.env.TOFU_TEST_WORKER_FIXTURE = started;
// Test simulations replace native and runtime boundaries in this process.
await import("./slow-startup.ts");
const { zigTorrentLayer } = await import("../../../src/api/modules/torrents/services/zigtorrent");
const { TorrentClient, torrentClientLayer } =
  await import("../../../src/api/modules/torrents/service");

await using cleanup = new AsyncDisposableStack();
const runtime = cleanup.use(
  ManagedRuntime.make(
    torrentClientLayer.pipe(Layer.provide(Layer.mergeAll(databaseLayer, zigTorrentLayer))),
  ),
);

const starting = Promise.allSettled([runtime.runPromise(TorrentClient)]);
// Trigger shutdown while the real engine is still opening its listener.
await waitFor(
  () => existsSync(started),
  (exists) => exists,
  10_000,
);
const shutdown = runtime.dispose();
const [startup] = await starting;
await shutdown;
assert.equal(startup?.status, "rejected");
console.log("Interrupted torrent startup released its resources");
