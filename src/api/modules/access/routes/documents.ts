import { Elysia } from "elysia";

import { version } from "../../../../../package.json";
import { accessPlugin } from "../plugin";

/** Public discovery stays outside the API prefix for other Tofu installations. */
export const publicDocumentsPlugin = new Elysia({
  name: "tofu-public-documents",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(accessPlugin)
  .get("/health", { public: true }, ({ set }) => {
    set.headers["cache-control"] = "no-store";
    return "ok";
  })
  .get("/.well-known/tofu", { public: true }, ({ access, set }) => {
    set.headers["cache-control"] = "no-store";
    return access.descriptor(version);
  });
