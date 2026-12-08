import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { ManagedRuntime } from "effect";
import { Elysia, t } from "elysia";

import { Database, databaseLayer } from "../../../src/api/lib/db";
import { instance } from "../../../src/api/lib/instance";
import { torrentDestinations } from "../../../src/db/schema";

const seedRuntime = ManagedRuntime.make(databaseLayer);
const db = await seedRuntime.runPromise(Database);
const downloadPath = join(instance.dataDir, "downloads");
await mkdir(downloadPath, { recursive: true });
db.insert(torrentDestinations)
  .values({
    autoAddTorrentFilesSince: Date.now(),
    deleteTorrentFileAfterAdd: true,
    downloadPath,
    id: "default",
    name: "Downloads",
  })
  .run();
await seedRuntime.dispose();
const { torrentServicePlugin } = await import("../../../src/api/modules/torrents/plugin");
const { servicesRuntime } = await import("../../../src/api/lib/services-runtime");

const app = new Elysia({ normalize: false, allowUnsafeValidationDetails: true })
  .onStop(() => servicesRuntime.dispose())
  .use(torrentServicePlugin)
  .get("/state", ({ torrents }) => torrents.refreshSnapshot(0))
  .get("/torrents/:id", ({ torrents, params }) => torrents.detail(params.id))
  .post(
    "/torrents/:id/peers",
    { body: t.Object({ peer: t.String() }, { additionalProperties: false }) },
    ({ torrents, params, body }) => torrents.addPeer(params.id, body.peer),
  )
  .post(
    "/torrents",
    { body: t.Object({ source: t.String() }, { additionalProperties: false }) },
    ({ torrents, body }) =>
      torrents.add(body.source, {
        downloadPath,
        paused: false,
      }),
  )
  .listen({ hostname: "127.0.0.1", port: 0 });

export type TorrentLifecycleApp = typeof app;

process.send?.({ port: app.server?.port });
process.once("message", async () => {
  await app.stop(true);
  process.disconnect?.();
});
