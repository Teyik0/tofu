import { mock } from "bun:test";

import * as sdk from "@zigtorrent/sdk";

const createEngine = sdk.create_engine;
// Disable TCP at the real native SDK boundary; file payload must travel over µTP.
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
        async apply_settings(settings: Parameters<typeof engine.apply_settings>[0]) {
          return await engine.apply_settings({
            ...settings,
            enable_incoming_tcp: false,
            enable_outgoing_tcp: false,
          });
        },
      },
      error: null,
    };
  },
}));
