import { desktopContext } from "@teyik0/furin-electrobun/server";
import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia } from "elysia";

import { sync } from "../../../sync";
import { accessPlugin } from "../access/plugin";
import { nativeServerActionSchema } from "./model";
import { remoteServersPlugin } from "./plugin";

/** Saved servers belong to the backend; only their windows require the native shell. */
export const remoteServersApiPlugin = new Elysia({
  name: "tofu-remote-servers-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(desktopContext)
  .use(remoteServersPlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .guard({ idempotent: false, owner: true })
  .get("/desktop/servers", ({ desktop, remoteServers }) =>
    Effect.runPromise(remoteServers.snapshot(desktop)),
  )
  .get("/desktop/servers/:id/threads", ({ params, remoteServers }) =>
    remoteServers.threads.refresh(params.id),
  )
  .get("/desktop/servers/:id/state", ({ params, remoteServers }) =>
    remoteServers.threads.snapshot(params.id),
  )
  .get(
    "/desktop/servers/:id/threads/:threadId/torrents/:torrentId",
    ({ params, remoteServers, request }) =>
      remoteServers.threads.readTorrent(
        params.id,
        params.threadId,
        params.torrentId,
        request.signal,
      ),
  )
  .post(
    "/desktop/servers",
    { body: nativeServerActionSchema },
    ({ body, desktop, remoteServers }) => Effect.runPromise(remoteServers.run(body, desktop)),
  );
