import { mock } from "bun:test";
import { readFileSync } from "node:fs";

import * as sdk from "@zigtorrent/sdk";

const requested = process.env.TOFU_TEST_WORKER_FIXTURE;
if (!requested) {
  throw new Error("DHT integration servers require a fixture configuration file");
}
const configuration: string = requested;
const createEngine = sdk.create_engine;
// Select local bootstrap nodes at the SDK boundary; the engine's routing and UDP remain real.
mock.module("@zigtorrent/sdk", () => ({
  ...sdk,
  async create_engine(options?: Parameters<typeof sdk.create_engine>[0]) {
    const opened = await createEngine(options);
    if (opened.error) {
      return opened;
    }
    const engine = opened.data;
    // The engine is a frozen object of closures, so a copy can replace one command.
    return {
      data: {
        ...engine,
        async dht_start(listener: Parameters<typeof engine.dht_start>[0]) {
          const fixtures: { nodes: Partial<Record<4 | 6, { host: string; port: number }>> } =
            JSON.parse(readFileSync(configuration, "utf8"));
          const bootstrap = Object.values(fixtures.nodes)
            .map((node) => `${node.host.includes(":") ? `[${node.host}]` : node.host}:${node.port}`)
            .join(",");
          return await engine.dht_start({ ...listener, ...(bootstrap ? { bootstrap } : {}) });
        },
      },
      error: null,
    };
  },
}));
