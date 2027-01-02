import { Context, Effect, Layer } from "effect";
import { ElysiaStatus } from "elysia";

import { version } from "../../../../package.json";
import { Database } from "../../lib/db";
import { instance } from "../../lib/instance";
import { openTorrentEngine } from "./helpers/engine";
import { ZigTorrent } from "./services/zigtorrent";

export class TorrentClient extends Context.Service<TorrentClient, Effect.Success<typeof make>>()(
  "tofu/torrent-client",
) {}

const make = Effect.gen(function* () {
  const db = yield* Database;
  const zig = yield* ZigTorrent;
  const engine = yield* Effect.acquireRelease(
    Effect.tryPromise({
      catch: (error) => error,
      try: () =>
        openTorrentEngine(
          {
            dataDir: instance.dataDir,
            defaultNetwork: {
              listenPort: instance.defaultListenPort,
              ...(instance.container ? { lsd: false, natPmp: false, natUpnp: false } : {}),
            },
            downloadPath: instance.defaultDownloadPath,
            mode: instance.desktop ? "desktop" : "server",
            network: { maxConnectionsPerTorrent: 40, userAgent: `Tofu/${version}` },
          },
          db,
          zig,
        ),
    }),
    (opened) =>
      Effect.promise(async () => {
        opened.cancelRanges();
        opened.cancelTorrentFetch();
        await opened.close();
      }),
  );
  const ready = yield* Effect.try({ catch: (error) => error, try: engine.assertReady });
  if (ready instanceof ElysiaStatus) {
    return yield* Effect.fail(new Error(ready.response.detail));
  }
  return engine;
});

export const torrentClientLayer = Layer.effect(TorrentClient, make);
