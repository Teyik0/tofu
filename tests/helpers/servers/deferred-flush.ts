import { mock } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import * as sdk from "@zigtorrent/sdk";

const directory = process.env.TOFU_TEST_WORKER_FIXTURE;
if (!directory?.endsWith("flushes")) {
  throw new Error("The native cache fixture requires its control directory");
}
const createEngine = sdk.create_engine;
// Delay only publication of real read-fence completions at the native SDK boundary.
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
        async reserve_range(...reservation: Parameters<typeof engine.reserve_range>) {
          if (existsSync(join(directory, "refuse"))) {
            const error = await engine.reserve_range(-1, reservation[1]);
            writeFileSync(join(directory, `${crypto.randomUUID()}.refused`), "");
            return error;
          }
          return await engine.reserve_range(...reservation);
        },
        async request_read_fence(handle: number, token: bigint) {
          const requested = await engine.request_read_fence(handle, token);
          if (requested.data) {
            writeFileSync(join(directory, `${requested.data.ticket}.pending`), "");
          }
          return requested;
        },
        async read_fence(handle: number, ticket: bigint) {
          const fence = await engine.read_fence(handle, ticket);
          if (fence.data?.status === "ready" && !existsSync(join(directory, `${ticket}.release`))) {
            return { data: { ...fence.data, status: "pending" as const }, error: null };
          }
          return fence;
        },
      },
      error: null,
    };
  },
}));
