import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia } from "elysia";

import { sync } from "../../../sync";
import { accessPlugin } from "../access/plugin";
import { qbittorrentImportSchema, startQbittorrentImportSchema } from "./model";
import { qbittorrentImportServicePlugin } from "./plugin";

export const qbittorrentImportPlugin = new Elysia({
  name: "tofu-qbittorrent-import-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(qbittorrentImportServicePlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .guard({ idempotent: false, owner: true })
  .get("/imports/qbittorrent", ({ qbittorrentImport }) => qbittorrentImport.status())
  .post(
    "/imports/qbittorrent",
    { body: startQbittorrentImportSchema },
    ({ body, qbittorrentImport }) => Effect.runPromise(qbittorrentImport.start(body)),
  )
  .post(
    "/imports/qbittorrent/preview",
    { body: qbittorrentImportSchema },
    ({ body, qbittorrentImport }) => Effect.runPromise(qbittorrentImport.preview(body)),
  )
  .post("/imports/qbittorrent/resume", ({ qbittorrentImport }) =>
    Effect.runPromise(qbittorrentImport.resume()),
  )
  .post("/imports/qbittorrent/stop", ({ qbittorrentImport }) => qbittorrentImport.stop());
