import { mock } from "bun:test";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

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
        reserve_range: async (
          _handle: number,
          reservation: Parameters<typeof engine.reserve_range>[1],
        ) => await engine.reserve_range(-1, reservation),
        async set_file_priorities(...selection: Parameters<typeof engine.set_file_priorities>) {
          await Bun.sleep(700);
          return await engine.set_file_priorities(...selection);
        },
      },
      error: null,
    };
  },
}));
const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
