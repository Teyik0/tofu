import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { TorrentClient } from "./service";
import { TorrentCompletions } from "./services/completions";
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

export const torrentCompletionsServicePlugin = new Elysia({
  name: "tofu-torrent-completions-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("torrentCompletions", Context.get(services, TorrentCompletions));

export const torrentCreationServicePlugin = new Elysia({
  name: "tofu-torrent-creation-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("torrentCreation", Context.get(services, TorrentCreation));
