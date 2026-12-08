import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia } from "elysia";

import { sync } from "../../../sync";
import { accessPlugin } from "../access/plugin";
import { updatesServicePlugin } from "./plugin";

export const updatesPlugin = new Elysia({
  name: "tofu-updates-api",
  prefix: "/updates",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(updatesServicePlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .guard({ administration: true, idempotent: false })
  .get("/", ({ updates }) => updates.snapshot())
  .post("/check", ({ updates }) => Effect.runPromise(updates.check()))
  .guard({ owner: true })
  .post("/prepare", ({ updates }) => Effect.runPromise(updates.prepare()))
  .post("/install", ({ updates }) => Effect.runPromise(updates.install()))
  .get("/download", ({ updates }) => Effect.runPromise(updates.download()));
