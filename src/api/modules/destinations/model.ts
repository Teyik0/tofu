import * as v from "valibot";

import { seedingRuleSchema } from "../torrents/helpers/settings-model";
import type { SeedingRule } from "../torrents/helpers/settings-model";

export const destinationIconNames = [
  "folder",
  "film",
  "tv",
  "music",
  "book",
  "gamepad",
  "code",
  "archive",
  "star",
  "heart",
  "cloud",
  "flame",
] as const;

export const updateDestinationSchema = v.strictObject({
  autoAddTorrentFiles: v.optional(v.boolean()),
  deleteTorrentFileAfterAdd: v.optional(v.nullable(v.boolean())),
  downloadPath: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
  icon: v.optional(v.picklist(destinationIconNames)),
  incompletePath: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(4096)))),
  moveFiles: v.optional(v.boolean()),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  pinned: v.optional(v.boolean()),
  seeding: v.optional(v.nullable(seedingRuleSchema)),
});

export const createDestinationSchema = v.omit(updateDestinationSchema, ["moveFiles"]);

export const destinationPresentationSchema = v.strictObject({
  icon: v.optional(v.picklist(destinationIconNames)),
  pinned: v.optional(v.boolean()),
});

/** A thread placed beneath an owner-created storage root, by root ID and relative folder. */
export const destinationWithinRootSchema = v.strictObject({
  folder: v.pipe(v.string(), v.maxLength(1024)),
  id: v.optional(v.string()),
  moveFiles: v.optional(v.boolean()),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  rootId: v.string(),
});

export const storageRootSchema = v.strictObject({
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
});

export type DestinationIconName = (typeof destinationIconNames)[number];

export interface Destination {
  /** New .torrent files in the folder since this time are added automatically; null disables it. */
  autoAddTorrentFilesSince: number | null;
  /** Overrides the global setting for this thread; null follows the global setting. */
  deleteTorrentFileAfterAdd: boolean | null;
  downloadPath: string;
  icon: DestinationIconName;
  id: string;
  incompletePath: string | null;
  name: string;
  pinned: boolean;
  seeding: SeedingRule | null;
}

export type DestinationInput = v.InferOutput<typeof updateDestinationSchema>;

export type DestinationPresentation = v.InferOutput<typeof destinationPresentationSchema>;
