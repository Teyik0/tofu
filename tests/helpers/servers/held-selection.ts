import { mock } from "bun:test";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

const held = join(instance.dataDir, "held-selection");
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
        async file_policy(handle: number) {
          if (existsSync(held)) {
            appendFileSync(held, ".");
          }
          const policy = await engine.file_policy(handle);
          return policy.data && existsSync(held)
            ? { data: { ...policy.data, pending: true }, error: null }
            : policy;
        },
      },
      error: null,
    };
  },
}));
