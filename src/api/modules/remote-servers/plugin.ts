import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { RemoteServers } from "./service";

export const remoteServersPlugin = new Elysia({
  name: "tofu-remote-servers",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("remoteServers", Context.get(services, RemoteServers));
