import { mock } from "bun:test";

import { instance } from "../../../src/api/lib/instance";
import * as start from "../../../src/api/modules/torrents/helpers/start";

const { torrentStart } = start;
let failed = false;

mock.module("../../../src/api/modules/torrents/helpers/start", () => ({
  ...start,
  torrentStart: (...args: Parameters<typeof torrentStart>) => {
    const parts = torrentStart(...args);
    return {
      ...parts,
      attachTorrent: async (...attached: Parameters<typeof parts.attachTorrent>) => {
        if (!failed) {
          failed = true;
          throw new Error("The engine refused this torrent");
        }
        await parts.attachTorrent(...attached);
      },
    };
  },
}));
const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", idleTimeout: 30, port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
