import { mock } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import * as sdk from "@zigtorrent/sdk";

import { instance } from "../../../src/api/lib/instance";

const held = join(instance.dataDir, "held-selection");
const answers = join(instance.dataDir, "held-answers");
const createEngine = sdk.create_engine;
const refusal = (call: string) => {
  const refused = join(instance.dataDir, `refused-${call}`);
  if (!existsSync(refused)) {
    return null;
  }
  const appearing = readFileSync(refused, "utf8");
  if (appearing) {
    writeFileSync(appearing, "mine");
  }
  return {
    data: null,
    error: { cause: null, code: "InvalidEngineOperation", message: `${call} refused` } as const,
  };
};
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
        start: async (...input: Parameters<typeof engine.start>) =>
          refusal("start") ?? (await engine.start(...input)),
        set_file_priorities: async (...input: Parameters<typeof engine.set_file_priorities>) =>
          refusal("set_file_priorities") ?? (await engine.set_file_priorities(...input)),
        set_upload_mode: async (handle: number, enabled: boolean) =>
          (enabled ? null : refusal("set_upload_mode")) ??
          (await engine.set_upload_mode(handle, enabled)),
        async file_policy(handle: number) {
          const policy = await engine.file_policy(handle);
          const applying = policy.data?.pending || policy.data?.applying;
          const holding = existsSync(held);
          if (holding) {
            appendFileSync(answers, applying ? "." : "!");
          }
          const refused = applying ? null : refusal("file_policy");
          if (refused) {
            return refused;
          }
          return policy.data && holding
            ? { data: { ...policy.data, pending: true }, error: null }
            : policy;
        },
      },
      error: null,
    };
  },
}));
