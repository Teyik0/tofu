import "@teyik0/furin/server-only";

import { Elysia } from "elysia";

import { httpPolicyPlugin } from "./lib/http-policy";
import { accessRoutesPlugin } from "./modules/access";
import { accessPlugin } from "./modules/access/plugin";
import { publicDocumentsPlugin } from "./modules/access/routes/documents";
import { anilistPlugin } from "./modules/anilist";
import { anilistServicePlugin } from "./modules/anilist/plugin";
import { anilistOpeningPlugin } from "./modules/anilist/routes/opening";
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
import { qbittorrentImportPlugin } from "./modules/qbittorrent-import";
import { remoteServersApiPlugin } from "./modules/remote-servers";
import { remoteServersPlugin } from "./modules/remote-servers/plugin";
import { telemetryPlugin } from "./modules/telemetry";
import { torrentPlugin } from "./modules/torrents";
import { torrentServicePlugin } from "./modules/torrents/plugin";
import { completionWebhookPlugin } from "./modules/torrents/routes/completion-webhook";
import { transmissionPlugin } from "./modules/transmission";
import { updatesPlugin } from "./modules/updates";

export const apiPlugin = new Elysia({
  name: "tofu-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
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
      .use(accessRoutesPlugin)
      .use(mediaLinksApiPlugin)
      .use(libraryAvailabilityPlugin)
      .use(linkedLibrariesPlugin)
      .use(playbackPositionsPlugin)
      .use(healthPlugin)
      .use(dashboardPlugin)
      .use(torrentPlugin)
      .use(completionWebhookPlugin)
      .use(transmissionPlugin)
      .use(qbittorrentImportPlugin)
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
      .use(updatesPlugin)
      .use(telemetryPlugin),
  );

export type Api = typeof apiPlugin;
