import { mock } from "bun:test";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

const held = join(instance.dataDir, "held-selection");
const createEngine = sdk.create_engine;
const refusal = (call: string) =>
  existsSync(join(instance.dataDir, `refused-${call}`))
    ? {
        data: null,
        error: { cause: null, code: "InvalidEngineOperation", message: `${call} refused` } as const,
      }
    : null;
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
        set_file_priorities: async (...input: Parameters<typeof engine.set_file_priorities>) =>
          refusal("set_file_priorities") ?? (await engine.set_file_priorities(...input)),
        set_upload_mode: async (handle: number, enabled: boolean) =>
          (enabled ? null : refusal("set_upload_mode")) ??
          (await engine.set_upload_mode(handle, enabled)),
        async file_policy(handle: number) {
          const refused = refusal("file_policy");
          if (refused) {
            return refused;
          }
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
