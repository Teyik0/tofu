import { mock } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

const configuredDelay = join(instance.dataDir, "slow-check-ms");
const delayMs = existsSync(configuredDelay)
  ? Number(readFileSync(configuredDelay, "utf8")) || 7000
  : 7000;
const createEngine = sdk.create_engine;

mock.module("@zigtorrent/sdk", () => ({
  ...sdk,
  async create_engine(options?: Parameters<typeof sdk.create_engine>[0]) {
    const opened = await createEngine(options);
    if (opened.error) {
      return opened;
    }
    const engine = opened.data;
    const slowUntil = new Map<number, number>();
    let placeholderStarts = 0;
    const slow = (handle: number) => {
      const until = slowUntil.get(handle);
      if (until === undefined) {
        return false;
      }
      if (Date.now() < until) {
        return true;
      }
      slowUntil.delete(handle);
      return false;
    };
    return {
      data: {
        ...engine,
        async start(request: Parameters<typeof engine.start>[0]) {
          const result = await engine.start(request);
          if (result.error === null) {
            if (request.resume_existing === true) {
              if (placeholderStarts > 0) {
                placeholderStarts -= 1;
              } else {
                slowUntil.set(result.data, Date.now() + delayMs);
              }
            } else if (request.torrent === undefined) {
              placeholderStarts += 1;
            }
          }
          return result;
        },
        async start_seed(request: Parameters<typeof engine.start_seed>[0]) {
          const result = await engine.start_seed(request);
          if (result.error === null && request.seed_mode !== true) {
            slowUntil.set(result.data, Date.now() + delayMs);
          }
          return result;
        },
        async remove(handle: number) {
          slowUntil.delete(handle);
          return await engine.remove(handle);
        },
        async pop_alerts() {
          const result = await engine.pop_alerts();
          if (result.error) {
            return result;
          }
          const alerts = [...result.data.alerts];
          for (const handle of slowUntil.keys()) {
            alerts.push({
              categories: [],
              error: null,
              handle,
              timestamp_ms: Date.now(),
              type: "torrent_checked",
            });
          }
          return { data: { ...result.data, alerts }, error: null };
        },
        async torrent_status(handle: number) {
          const result = await engine.torrent_status(handle);
          if (result.error === null && slow(handle)) {
            return {
              data: {
                ...result.data,
                is_finished: false,
                is_seeding: false,
                paused: false,
                pieces_verified: 0,
                progress: 0,
                progress_ppm: 0,
                state: "checking_files" as const,
                total_wanted_done_bytes: 0n,
              },
              error: null,
            };
          }
          return result;
        },
      },
      error: null,
    };
  },
}));

const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", idleTimeout: 1, port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
