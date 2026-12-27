import { mock } from "bun:test";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

const shutdown = new AbortController();
const createEngine = sdk.create_engine;
mock.module("@zigtorrent/sdk", () => ({
  ...sdk,
  async create_engine(options?: Parameters<typeof sdk.create_engine>[0]) {
    const opened = await createEngine(options);
    if (opened.error) {
      return opened;
    }
    const engine = opened.data;
    return {
      data: {
        ...engine,
        remove(...args: Parameters<typeof engine.remove>) {
          if (shutdown.signal.aborted) {
            process.exit(0);
          }
          return engine.remove(...args);
        },
      },
      error: null,
    };
  },
}));
const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", idleTimeout: 30, port: instance.port });
process.once("SIGTERM", async () => {
  shutdown.abort();
  await app.stop(true);
  process.exit(1);
});
