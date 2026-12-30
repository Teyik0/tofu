import { Context } from "effect";
import { Elysia } from "elysia";

import { databasePlugin, services } from "../../lib/services-runtime";
import { QbittorrentImport } from "./service";

export const qbittorrentImportServicePlugin = new Elysia({
  name: "tofu-qbittorrent-import-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(databasePlugin)
  .decorate("qbittorrentImport", Context.get(services, QbittorrentImport));
