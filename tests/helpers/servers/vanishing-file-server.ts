import { mock } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

const vanishing = join(instance.dataDir, "vanishing-file");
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
          if (status.data?.is_finished && existsSync(vanishing)) {
            rmSync(readFileSync(vanishing, "utf8"));
            rmSync(vanishing);
          }
          return status;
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
