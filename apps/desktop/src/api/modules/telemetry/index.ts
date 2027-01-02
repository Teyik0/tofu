import { furinSync } from "@teyik0/furin/sync";
import { Elysia } from "elysia";

import { sync } from "../../../sync";
import { accessPlugin } from "../access/plugin";
import { telemetryConsentSchema } from "./model";
import { telemetryServicePlugin } from "./plugin";

export const telemetryPlugin = new Elysia({
  name: "tofu-telemetry-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(telemetryServicePlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .guard({ idempotent: false, owner: true })
  .get("/telemetry", ({ telemetry }) => telemetry.snapshot())
  .put("/telemetry", { body: telemetryConsentSchema }, ({ body, telemetry }) =>
    telemetry.setConsent(body.enabled),
  );
