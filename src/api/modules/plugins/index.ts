import { desktopContext } from "@teyik0/furin-electrobun/server";
import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia, ElysiaStatus, problem } from "elysia";

import { sync } from "../../../sync";
import { httpPolicyPlugin } from "../../lib/http-policy";
import { openExternalUrl } from "../../lib/native-opening";
import { accessPlugin } from "../access/plugin";
import { anilistServicePlugin } from "../anilist/plugin";
import {
  isCredentialPlugin,
  pluginConfigurationSchema,
  pluginCredentialPages,
  rssSourceSchema,
  torznabSourceSchema,
} from "./model";

export const pluginsPlugin = new Elysia({
  name: "tofu-plugins-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(desktopContext)
  .use(furinSync(sync))
  .use(anilistServicePlugin)
  .use(accessPlugin)
  .use(httpPolicyPlugin)
  .guard({ administration: true })
  .get("/plugins/rss", { noStore: true }, ({ plugins }) => plugins.rssSources())
  .get("/plugins/torznab", { noStore: true }, ({ plugins }) => plugins.torznabSources())
  .post(
    "/plugins/:id/credentials/open",
    { idempotent: false },
    async ({ caller, desktop, params }) => {
      if (!isCredentialPlugin(params.id)) {
        return problem(400, { detail: "This plugin does not use an API key" });
      }
      const url = pluginCredentialPages[params.id];
      // Only the host's own window opens the host browser; remote callers open it themselves.
      if (caller.kind !== "owner" || !desktop) {
        return { opened: false, url };
      }
      const failed = await openExternalUrl(
        desktop,
        url,
        "Unable to open the API key page in your browser",
      );
      if (failed) {
        return failed;
      }
      return { opened: true, url };
    },
  )
  // Plugin changes alter the dashboard, the plugin pages and the AniList library.
  .onBeforeHandle(({ invalidate }) => {
    invalidate("/api/automation");
    invalidate("/api/plugins/rss");
    invalidate("/api/plugins/torznab");
    invalidate({ path: "/", type: "layout" });
    invalidate({ path: "/settings/plugins", type: "page" });
    invalidate({ path: "/anilist", type: "page" });
  })
  .post("/plugins/rss", { body: rssSourceSchema }, ({ plugins, body }) =>
    plugins.saveRss(null, body),
  )
  .put("/plugins/rss/:id", { body: rssSourceSchema }, ({ plugins, params, body }) =>
    plugins.saveRss(params.id, body),
  )
  .delete("/plugins/rss/:id", ({ plugins, params }) => plugins.removeRss(params.id))
  .post("/plugins/torznab", { body: torznabSourceSchema }, ({ body, plugins, request, server }) => {
    server?.timeout(request, 0);
    return Effect.runPromise(plugins.saveTorznab(null, body));
  })
  .put(
    "/plugins/torznab/:id",
    { body: torznabSourceSchema },
    ({ body, params, plugins, request, server }) => {
      server?.timeout(request, 0);
      return Effect.runPromise(plugins.saveTorznab(params.id, body));
    },
  )
  .delete("/plugins/torznab/:id", ({ plugins, params }) => plugins.removeTorznab(params.id))
  .post(
    "/plugins/:id/test",
    async ({ anilist, releaseAutomation, plugins, params, request, server }) => {
      server?.timeout(request, 0);
      const tested =
        params.id === "anilist"
          ? await Effect.runPromise(anilist.list())
          : await Effect.runPromise(plugins.test(params.id));
      if (tested instanceof ElysiaStatus) {
        return tested;
      }
      return releaseAutomation.snapshot();
    },
  )
  .post(
    "/plugins/:id/connect",
    { body: pluginConfigurationSchema },
    async ({ plugins, releaseAutomation, params, body }) => {
      const connected = await Effect.runPromise(plugins.connect(params.id, body));
      if (connected instanceof ElysiaStatus) {
        return connected;
      }
      return releaseAutomation.snapshot();
    },
  )
  .put(
    "/plugins/:id",
    { body: pluginConfigurationSchema },
    ({ plugins, anilist, releaseAutomation, params, body }) => {
      const configured = plugins.configure(params.id, body);
      if (configured instanceof ElysiaStatus) {
        return configured;
      }
      if (params.id === "anilist" && !body.enabled) {
        anilist.suspend();
      }
      return releaseAutomation.snapshot();
    },
  );
