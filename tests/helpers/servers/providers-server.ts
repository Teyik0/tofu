import { desktopApp } from "@teyik0/furin-electrobun/server";
import { furinSync } from "@teyik0/furin/sync";
import { Context } from "effect";
import { Elysia } from "elysia";

import { instance } from "../../../src/api/lib/instance";
import { services, servicesRuntime } from "../../../src/api/lib/services-runtime";
import { accessRoutesPlugin } from "../../../src/api/modules/access";
import { accessPlugin } from "../../../src/api/modules/access/plugin";
import { publicDocumentsPlugin } from "../../../src/api/modules/access/routes/documents";
import { anilistPlugin } from "../../../src/api/modules/anilist";
import { anilistOpeningPlugin } from "../../../src/api/modules/anilist/routes/opening";
import { automationPlugin } from "../../../src/api/modules/automation";
import { dashboardPlugin } from "../../../src/api/modules/dashboard";
import { desktopPlugin } from "../../../src/api/modules/desktop";
import { destinationsPlugin } from "../../../src/api/modules/destinations";
import { discoveryPlugin } from "../../../src/api/modules/discovery";
import {
  libraryAvailabilityPlugin,
  linkedLibrariesPlugin,
} from "../../../src/api/modules/linked-libraries";
import { mediaLinksApiPlugin, mediaLinksPlugin } from "../../../src/api/modules/player";
import { pluginsPlugin } from "../../../src/api/modules/plugins";
import { torrentPlugin } from "../../../src/api/modules/torrents";
import { TorrentClient } from "../../../src/api/modules/torrents/service";
import { sync } from "../../../src/sync";

const app = new Elysia({
  name: "tofu-providers-integration",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(accessPlugin)
  .use(desktopApp(({ access }) => ({ admission: access.admit.bind(access) })))
  .use(publicDocumentsPlugin)
  .use(mediaLinksPlugin)
  .use(furinSync(sync))
  .group("/api", (api) =>
    api
      .use(accessRoutesPlugin)
      .use(anilistPlugin)
      .use(anilistOpeningPlugin)
      .use(automationPlugin)
      .use(dashboardPlugin)
      .use(destinationsPlugin)
      .use(desktopPlugin)
      .use(discoveryPlugin)
      .use(libraryAvailabilityPlugin)
      .use(linkedLibrariesPlugin)
      .use(mediaLinksApiPlugin)
      .use(pluginsPlugin)
      .use(torrentPlugin),
  )
  .onStart(() => {
    Context.get(services, TorrentClient).startCompletions(() => undefined);
  })
  .onStop(() => servicesRuntime.dispose())
  .listen({ hostname: "127.0.0.1", idleTimeout: 30, port: instance.port });

process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
