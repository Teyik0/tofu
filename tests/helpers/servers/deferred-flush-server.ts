import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";

process.env.TOFU_TEST_WORKER_FIXTURE = join(instance.dataDir, "flushes");

// Test simulations replace native and runtime boundaries in this process.
await import("./deferred-flush.ts");
const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", idleTimeout: 30, port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
