import { Context } from "effect";
import { Elysia } from "elysia";

import { databasePlugin, services } from "../../lib/services-runtime";
import { discoveryServicePlugin } from "../discovery/plugin";
import { pluginRegistryPlugin } from "../plugins/plugin";
import { torrentServicePlugin } from "../torrents/plugin";
import { ReleaseAutomation } from "./release-automation";
import { Automation } from "./service";

export const automationServicePlugin = new Elysia({
  name: "tofu-automation-service",
  normalize: false,
})
  .use(databasePlugin)
  .decorate("automation", Context.get(services, Automation));

export const releaseAutomationPlugin = new Elysia({
  name: "tofu-release-automation-service",
  normalize: false,
})
  .use(automationServicePlugin)
  .use(discoveryServicePlugin)
  .use(pluginRegistryPlugin)
  .use(torrentServicePlugin)
  .decorate("releaseAutomation", Context.get(services, ReleaseAutomation));
