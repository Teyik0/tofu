import { mock } from "bun:test";

import { instance } from "../../../src/api/lib/instance";
import * as policy from "../../../src/api/modules/torrents/helpers/policy";

const { queuedTransfers } = policy;

mock.module("../../../src/api/modules/torrents/helpers/policy", () => ({
  ...policy,
  queuedTransfers: (
    candidates: Parameters<typeof queuedTransfers>[0],
    settings: Parameters<typeof queuedTransfers>[1],
  ) => queuedTransfers(candidates, settings, 8),
}));
const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", idleTimeout: 30, port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
