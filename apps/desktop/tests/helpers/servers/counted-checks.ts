import { mock } from "bun:test";
import { appendFileSync } from "node:fs";

import * as sdk from "@zigtorrent/sdk";

const requested = process.env.TOFU_TEST_WORKER_FIXTURE;
if (!requested?.endsWith("started-checks")) {
  throw new Error("The counted checks fixture requires its output file");
}
const output: string = requested;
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
        async start_seed(request: Parameters<typeof engine.start_seed>[0]) {
          appendFileSync(output, `${request.source_path}\n`);
          return await engine.start_seed(request);
        },
      },
      error: null,
    };
  },
}));
