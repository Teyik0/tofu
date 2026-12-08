import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia } from "elysia";

import { sync } from "../../../sync";
import { accessPlugin } from "../access/plugin";
import { torrentServicePlugin } from "../torrents/plugin";
import {
  createDestinationSchema,
  destinationPresentationSchema,
  destinationWithinRootSchema,
  storageRootSchema,
  updateDestinationSchema,
} from "./model";
import { destinationsServicePlugin, storageRootsServicePlugin } from "./plugin";

export const destinationsPlugin = new Elysia({
  name: "tofu-destinations-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(torrentServicePlugin)
  .use(destinationsServicePlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .guard({ administration: true, idempotent: false })
  .post("/destinations", { body: createDestinationSchema, owner: true }, ({ destinations, body }) =>
    Effect.runPromise(destinations.save(null, body)),
  )
  .put(
    "/destinations/:id",
    { body: updateDestinationSchema, owner: true },
    ({ destinations, params, body, server, request }) => {
      server?.timeout(request, 0);
      return Effect.runPromise(destinations.save(params.id, body));
    },
  )
  .post(
    "/destinations/within-root",
    { body: destinationWithinRootSchema },
    ({ destinations, body, server, request }) => {
      if (body.id !== undefined) {
        server?.timeout(request, 0);
      }
      return Effect.runPromise(destinations.saveWithinRoot(body));
    },
  )
  .patch(
    "/destinations/:id",
    { body: destinationPresentationSchema },
    ({ torrents, params, body }) => torrents.updateDestinationPresentation(params.id, body),
  )
  .delete("/destinations/:id", ({ destinations, params }) =>
    Effect.runPromise(destinations.remove(params.id)),
  );

/** Remote administrators see root names only; host paths stay with the owner. */
export const storageRootsPlugin = new Elysia({
  name: "tofu-storage-roots-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(storageRootsServicePlugin)
  .use(accessPlugin)
  .get("/storage-roots", { administration: true }, ({ caller, storageRoots }) =>
    storageRoots.list().map((root) => ({
      id: root.id,
      name: root.name,
      path: caller.kind === "owner" ? root.path : null,
    })),
  )
  .post("/storage-roots", { body: storageRootSchema, owner: true }, ({ body, storageRoots }) =>
    Effect.runPromise(storageRoots.add(body.name, body.path)),
  )
  .delete("/storage-roots/:id", { owner: true }, ({ params, storageRoots }) =>
    storageRoots.remove(params.id),
  );
