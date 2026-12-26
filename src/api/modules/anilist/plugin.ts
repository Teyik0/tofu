import { Context } from "effect";
import { Elysia } from "elysia";

import { databasePlugin, services } from "../../lib/services-runtime";
import { automationServicePlugin, releaseAutomationPlugin } from "../automation/plugin";
import { discoveryServicePlugin } from "../discovery/plugin";
import { pluginRegistryPlugin } from "../plugins/plugin";
import { torrentServicePlugin } from "../torrents/plugin";
import { AniList } from "./service";
import { AniListCatalog } from "./services/catalog";
import { AniListNotifications } from "./services/notifications";
import { AniListReleases } from "./services/release-search";

export const anilistServicePlugin = new Elysia({
  name: "tofu-anilist-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(databasePlugin)
  .use(automationServicePlugin)
  .use(releaseAutomationPlugin)
  .use(discoveryServicePlugin)
  .use(pluginRegistryPlugin)
  .use(torrentServicePlugin)
  .decorate("anilist", Context.get(services, AniList))
  .decorate("anilistCatalog", Context.get(services, AniListCatalog))
  .decorate("anilistNotifications", Context.get(services, AniListNotifications))
  .decorate("anilistReleases", Context.get(services, AniListReleases));
