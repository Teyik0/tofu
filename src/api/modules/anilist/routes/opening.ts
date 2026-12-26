import { desktopContext } from "@teyik0/furin-electrobun/server";
import { furinSync } from "@teyik0/furin/sync";
import { Elysia, problem } from "elysia";
import * as v from "valibot";

import { sync } from "../../../../sync";
import { openExternalUrl } from "../../../lib/native-opening";
import { accessPlugin } from "../../access/plugin";

const animePath = /^\/anime\/[1-9]\d*(?:\/[^/]+)?\/?$/u;
export const anilistOpeningPlugin = new Elysia({
  name: "tofu-anilist-opening",
  prefix: "/anilist",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(desktopContext)
  .use(accessPlugin)
  .use(furinSync(sync))
  .post(
    "/open",
    {
      body: v.strictObject({ url: v.pipe(v.string(), v.maxLength(2000)) }),
      idempotent: false,
      personal: true,
    },
    async ({ body, caller, desktop }) => {
      const url = URL.canParse(body.url) ? new URL(body.url) : null;
      if (
        url?.origin !== "https://anilist.co" ||
        url.username ||
        url.password ||
        !(url.pathname === "/api/v2/oauth/authorize" || animePath.test(url.pathname))
      ) {
        return problem(400, { detail: "Invalid AniList URL" });
      }
      // Only the host's own window opens the host browser; remote callers open it themselves.
      if (caller.kind !== "owner" || !desktop) {
        return { opened: false, url: url.href };
      }
      const failed = await openExternalUrl(
        desktop,
        url.href,
        "Unable to open AniList in your browser",
      );
      if (failed) {
        return failed;
      }
      return { opened: true, url: url.href };
    },
  );
