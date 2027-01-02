import { Context } from "effect";
import { Elysia } from "elysia";

import { databasePlugin, services } from "../../lib/services-runtime";
import { discoveryServicePlugin } from "../discovery/plugin";
import { pluginRegistryPlugin } from "../plugins/plugin";
import { torrentServicePlugin } from "../torrents/plugin";
import { Automation } from "./service";
import { ReleaseAutomation } from "./services/release-automation";

export const automationServicePlugin = new Elysia({
  name: "tofu-automation-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(databasePlugin)
  .decorate("automation", Context.get(services, Automation));

export const releaseAutomationPlugin = new Elysia({
  name: "tofu-release-automation-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(automationServicePlugin)
  .use(discoveryServicePlugin)
  .use(pluginRegistryPlugin)
  .use(torrentServicePlugin)
  .decorate("releaseAutomation", Context.get(services, ReleaseAutomation));
