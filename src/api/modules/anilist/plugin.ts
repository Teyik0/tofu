import { Context } from "effect";
import { Elysia } from "elysia";

import { databasePlugin, services } from "../../lib/services-runtime";
import { automationServicePlugin, releaseAutomationPlugin } from "../automation/plugin";
import { discoveryServicePlugin } from "../discovery/plugin";
import { pluginRegistryPlugin } from "../plugins/plugin";
import { torrentServicePlugin } from "../torrents/plugin";
import { AniListCatalog } from "./catalog-service";
import { AniListNotifications } from "./notification-service";
import { AniListReleases } from "./release-search";
import { AniList } from "./service";

export const anilistServicePlugin = new Elysia({ name: "tofu-anilist-service", normalize: false })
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
