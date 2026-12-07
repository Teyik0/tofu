import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { Openings } from "./opening";

export const openingsServicePlugin = new Elysia({
  name: "tofu-openings-service",
  normalize: false,
}).decorate("torrentOpenings", Context.get(services, Openings));
