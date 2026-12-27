import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia } from "elysia";

import { sync } from "../../../../sync";
import { accessPlugin } from "../../access/plugin";
import { completionWebhookSchema } from "../model";
import { torrentCompletionsServicePlugin } from "../plugin";

export const completionWebhookPlugin = new Elysia({
  name: "tofu-completion-webhook-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(torrentCompletionsServicePlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .guard({ idempotent: false, owner: true })
  .get("/completion-webhook", ({ torrentCompletions }) => torrentCompletions.snapshot())
  .put("/completion-webhook", { body: completionWebhookSchema }, ({ body, torrentCompletions }) =>
    torrentCompletions.configure(body.url),
  )
  .post("/completion-webhook/test", ({ invalidate, torrentCompletions }) => {
    invalidate("/api/completion-webhook");
    return Effect.runPromise(torrentCompletions.test());
  });
