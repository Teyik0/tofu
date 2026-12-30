import type { Engine } from "@zigtorrent/sdk";
import { create_engine } from "@zigtorrent/sdk";
import { Context, Effect, Layer } from "effect";
import { createLogger } from "evlog";

import { instance } from "../../../lib/instance";
import { activeTransfersMax, transfersMax } from "../helpers/native";

export class ZigTorrent extends Context.Service<ZigTorrent, Engine>()("tofu/zigtorrent") {}

// The native SDK allows one Engine per process, so it lives as long as the services runtime.
const make = Effect.acquireRelease(
  Effect.gen(function* () {
    const opened = yield* Effect.tryPromise({
      catch: (error) => error,
      try: () =>
        create_engine({
          // Each network session starts its DHT with its own bootstrap and port.
          network_autostart: false,
          capacity: {
            active_transfers_max: activeTransfersMax,
            // Capacities are ceilings: each connected peer uses one engine I/O thread, started on demand.
            download_peers_max: 64,
            seed_peers_max: 128,
            // Empty slots are free; each loaded torrent costs about 0.6 MB, paused or not.
            transfers_max: transfersMax,
          },
        }),
    });
    if (opened.error) {
      return yield* Effect.fail(
        new Error(`Unable to open the torrent engine: ${opened.error.message}`),
      );
    }
    return opened.data;
  }),
  (engine) =>
    Effect.promise(async () => {
      const closed = await engine.close();
      if (closed.error) {
        // Shutdown has no caller to return the failure to, so a failed close is logged.
        const log = createLogger({
          component: "zigtorrent",
          dataDir: instance.dataDir,
          error: closed.error,
          operation: "close",
        });
        log.setLevel("error");
        log.emit();
      }
    }),
);

export const zigTorrentLayer = Layer.effect(ZigTorrent, make);
