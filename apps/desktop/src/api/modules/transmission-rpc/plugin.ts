import { Context } from "effect";
import { Elysia } from "elysia";

import { services } from "../../lib/services-runtime";
import { TransmissionRpc } from "./service";

export const transmissionRpcServicePlugin = new Elysia({
  name: "tofu-transmission-rpc-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
}).decorate("transmissionRpc", Context.get(services, TransmissionRpc));
