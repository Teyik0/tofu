import { mock } from "bun:test";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

const { create_engine: createEngine } = sdk;

mock.module("@zigtorrent/sdk", () => ({
  ...sdk,
  create_engine: (options?: Parameters<typeof createEngine>[0]) =>
    createEngine({ ...options, capacity: { ...options?.capacity, active_transfers_max: 2 } }),
}));
const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", idleTimeout: 30, port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
