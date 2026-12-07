import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { TorrentCreation } from "./creation";
import { TorrentFolders } from "./folders";
import { TorrentClient } from "./layer";

export const torrentServicePlugin = new Elysia({
  name: "tofu-torrent-service",
  normalize: false,
}).decorate({
  torrentFolders: Context.get(services, TorrentFolders),
  torrents: Context.get(services, TorrentClient),
});

export const torrentCreationServicePlugin = new Elysia({
  name: "tofu-torrent-creation-service",
  normalize: false,
}).decorate("torrentCreation", Context.get(services, TorrentCreation));
