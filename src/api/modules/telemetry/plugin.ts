import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { Telemetry } from "./service";

export const telemetryServicePlugin = new Elysia({
  name: "tofu-telemetry-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("telemetry", Context.get(services, Telemetry));
