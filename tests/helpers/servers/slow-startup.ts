import { mock } from "bun:test";
import { writeFileSync } from "node:fs";

import * as sdk from "@zigtorrent/sdk";

const marker = process.env.TOFU_TEST_WORKER_FIXTURE;
if (!marker) {
  throw new Error("The startup fixture requires its marker path");
}
const createEngine = sdk.create_engine;
// Hold the listener at the native SDK boundary so shutdown arrives while startup is pending.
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
        async listen_tcp(listen: Parameters<typeof engine.listen_tcp>[0]) {
          writeFileSync(marker, "started");
          await Bun.sleep(2000);
          return await engine.listen_tcp(listen);
        },
      },
      error: null,
    };
  },
}));
