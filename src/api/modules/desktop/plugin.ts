import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { Openings } from "./service";

export const openingsServicePlugin = new Elysia({
  name: "tofu-openings-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("torrentOpenings", Context.get(services, Openings));
