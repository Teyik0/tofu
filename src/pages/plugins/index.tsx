import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/plugins/")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "Plugins — Tofu" }] }))
  .page(() => null);
