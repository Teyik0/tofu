import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { TorrentClient } from "./service";
import { TorrentCreation } from "./services/creation";
import { TorrentFolders } from "./services/folders";

export const torrentServicePlugin = new Elysia({
  name: "tofu-torrent-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate({
  torrentFolders: Context.get(services, TorrentFolders),
  torrents: Context.get(services, TorrentClient),
});

export const torrentCreationServicePlugin = new Elysia({
  name: "tofu-torrent-creation-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("torrentCreation", Context.get(services, TorrentCreation));
