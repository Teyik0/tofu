import { mock } from "bun:test";

import * as sdk from "@zigtorrent/sdk";

const createEngine = sdk.create_engine;
// Local WebRTC needs no STUN provider; the test's network settings keep peers off TCP discovery.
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
        async set_rtc_trackers(rtc: Parameters<typeof engine.set_rtc_trackers>[0]) {
          return await engine.set_rtc_trackers({ ...rtc, stun_server: undefined });
        },
      },
      error: null,
    };
  },
}));
