import "@teyik0/furin/server-only";

import { Elysia } from "elysia";
import { toMiddlewareOptions } from "evlog";
import { evlog, useLogger } from "evlog/elysia";

import { config } from "../../evlog.config";
import { httpPolicyPlugin } from "./lib/http-policy";
import { instance } from "./lib/instance";
import { accessRoutesPlugin } from "./modules/access";
import { publicDocumentsPlugin } from "./modules/access/documents";
import { accessPlugin } from "./modules/access/plugin";
import { anilistPlugin } from "./modules/anilist";
import { anilistOpeningPlugin } from "./modules/anilist/opening";
import { anilistServicePlugin } from "./modules/anilist/plugin";
import { automationPlugin } from "./modules/automation";
import { releaseAutomationPlugin } from "./modules/automation/plugin";
import { dashboardPlugin } from "./modules/dashboard";
import { desktopPlugin } from "./modules/desktop";
import { destinationsPlugin, storageRootsPlugin } from "./modules/destinations";
import { discoveryPlugin } from "./modules/discovery";
import { discoveryServicePlugin } from "./modules/discovery/plugin";
import { healthPlugin } from "./modules/health";
import { libraryAvailabilityPlugin, linkedLibrariesPlugin } from "./modules/linked-libraries";
import {
  mediaLinksApiPlugin,
  mediaLinksPlugin,
  playbackPositionsPlugin,
  playerPlugin,
} from "./modules/player";
import { pluginsPlugin } from "./modules/plugins";
import { pluginRegistryPlugin } from "./modules/plugins/plugin";
import { remoteServersApiPlugin } from "./modules/remote-servers";
import { remoteServersPlugin } from "./modules/remote-servers/plugin";
import { torrentPlugin } from "./modules/torrents";
import { torrentServicePlugin } from "./modules/torrents/plugin";
import { transmissionPlugin } from "./modules/transmission";
import { updatesPlugin } from "./modules/updates";

export const apiPlugin = new Elysia({ name: "tofu-api", normalize: false })
  .use(evlog(toMiddlewareOptions(config)))
  .use(anilistServicePlugin)
  .use(releaseAutomationPlugin)
  .use(discoveryServicePlugin)
  .use(pluginRegistryPlugin)
  .use(torrentServicePlugin)
  .use(remoteServersPlugin)
  .use(accessPlugin)
  .use(publicDocumentsPlugin)
  .use(mediaLinksPlugin)
  .use(httpPolicyPlugin)
  .group("/api", (app) =>
    app
      .derive(() => ({ log: useLogger() }))
      .onBeforeHandle(({ log }) => {
        log.set({
          component: "api",
          dataDir: instance.dataDir,
          operation: "request",
        });
      })
      .use(accessRoutesPlugin)
      .use(mediaLinksApiPlugin)
      .use(libraryAvailabilityPlugin)
      .use(linkedLibrariesPlugin)
      .use(playbackPositionsPlugin)
      .use(healthPlugin)
      .use(dashboardPlugin)
      .use(torrentPlugin)
      .use(transmissionPlugin)
      .use(destinationsPlugin)
      .use(storageRootsPlugin)
      .use(anilistPlugin)
      .use(anilistOpeningPlugin)
      .use(automationPlugin)
      .use(discoveryPlugin)
      .use(pluginsPlugin)
      .use(playerPlugin)
      .use(desktopPlugin)
      .use(remoteServersApiPlugin)
      .use(updatesPlugin),
  );

export type Api = typeof apiPlugin;
