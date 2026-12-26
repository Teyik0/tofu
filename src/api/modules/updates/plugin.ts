import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { Updates } from "./service";

export const updatesServicePlugin = new Elysia({
  name: "tofu-updates-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("updates", Context.get(services, Updates));
