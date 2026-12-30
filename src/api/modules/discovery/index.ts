import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia } from "elysia";

import { sync } from "../../../sync";
import { accessPlugin } from "../access/plugin";
import { mcpToolPlugin } from "../mcp/helpers/tools";
import { addReleaseSchema, discoverySchema } from "./model";
import { discoveryServicePlugin } from "./plugin";

export const discoveryPlugin = new Elysia({
  name: "tofu-discovery-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(discoveryServicePlugin)
  .use(accessPlugin)
  .use(mcpToolPlugin)
  .use(furinSync(sync))
  .guard({ idempotent: false, management: true })
  .post(
    "/discover",
    {
      body: discoverySchema,
      mcp: {
        description:
          "Search the enabled sources for releases by title. Omit sources to search all of them.",
        name: "search_releases",
        readOnly: true,
      },
    },
    ({ discovery, body, request, server }) => {
      server?.timeout(request, 0);
      return Effect.runPromise(discovery.discover(body.query, body.sources));
    },
  )
  .post(
    "/discover/add",
    {
      body: addReleaseSchema,
      mcp: {
        description:
          "Download a release returned by search_releases, from its id and sourceId, into a destination of list_torrents.",
        name: "add_release",
      },
    },
    ({ discovery, body, request, server }) => {
      server?.timeout(request, 0);
      return Effect.runPromise(
        discovery.addRelease(body.sourceId, body.id, body.destinationId, body.paused),
      );
    },
  );
