import { defineRoute } from "@teyik0/furin";

export const route = defineRoute("/plugins/sources/")
  .config({ mode: "ssr" })
  .loader(({ redirect }) => {
    throw redirect("/settings/plugins");
  })
  .page(() => null);
