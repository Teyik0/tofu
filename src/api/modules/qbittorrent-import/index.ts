import { Effect } from "effect";
import { Elysia } from "elysia";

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
  .post(
    "/imports/qbittorrent/preview",
    { body: qbittorrentImportSchema, owner: true },
    ({ body, qbittorrentImport }) => Effect.runPromise(qbittorrentImport.preview(body)),
  )
  .get("/imports/qbittorrent", { owner: true }, ({ qbittorrentImport }) =>
    qbittorrentImport.status(),
  )
  .post(
    "/imports/qbittorrent",
    { body: startQbittorrentImportSchema, owner: true },
    ({ body, qbittorrentImport }) => Effect.runPromise(qbittorrentImport.start(body)),
  )
  .post("/imports/qbittorrent/stop", { owner: true }, ({ qbittorrentImport }) =>
    qbittorrentImport.stop(),
  );
