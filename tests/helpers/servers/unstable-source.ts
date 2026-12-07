import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import * as sdk from "@zigtorrent/sdk";

const directory = process.env.TOFU_TEST_WORKER_FIXTURE;
if (!directory) {
  throw new Error("The unstable source fixture requires its download directory");
}
const createEngine = sdk.create_engine;
let replaced = false;
// Replace the real source after metadata registration and before native verification starts.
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
        async admit_storage(handle: number) {
          if (!replaced) {
            replaced = true;
            writeFileSync(join(directory, "Unstable.txt"), Buffer.alloc(65_536, 0x42));
          }
          return await engine.admit_storage(handle);
        },
      },
      error: null,
    };
  },
}));
