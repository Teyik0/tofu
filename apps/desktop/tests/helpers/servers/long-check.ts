import { mock } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

const held = join(instance.dataDir, "long-check");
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
        async torrent_status(handle: number) {
          const status = await engine.torrent_status(handle);
          return status.data && existsSync(held)
            ? {
                data: {
                  ...status.data,
                  is_finished: false,
                  progress: 0.5,
                  state: "checking_files" as const,
                },
                error: null,
              }
            : status;
        },
      },
      error: null,
    };
  },
}));
