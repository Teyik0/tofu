import "@teyik0/furin/server-only";
import { Context } from "effect";
import { Elysia } from "elysia";

import { databasePlugin, services } from "../../lib/services-runtime";
import { torrentServicePlugin } from "../torrents/plugin";
import { Destinations } from "./service";
import { StorageRoots } from "./services/storage-roots";

export const storageRootsServicePlugin = new Elysia({
  name: "tofu-storage-roots-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(databasePlugin)
  .use(torrentServicePlugin)
  .decorate("storageRoots", Context.get(services, StorageRoots));

export const destinationsServicePlugin = new Elysia({
  name: "tofu-destinations-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(storageRootsServicePlugin)
  .decorate("destinations", Context.get(services, Destinations));
