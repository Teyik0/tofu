import * as v from "valibot";

import { seedingLimitsSchema } from "../torrents/helpers/settings-model";
import { torrentOrganizationSchema } from "../torrents/model";

const ids = v.pipe(
  v.array(v.pipe(v.string(), v.regex(/^[0-9a-f]{40}$/iu), v.toLowerCase())),
  v.minLength(1),
  v.maxLength(10_000),
);
const labels = torrentOrganizationSchema.entries.tags;

const torrentAddSchema = v.strictObject({
  "download-dir": v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(4096))),
  filename: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(65_536),
      v.regex(/^magnet:/iu, "Only magnet links are accepted as a filename"),
    ),
  ),
  labels: v.optional(labels, []),
  metainfo: v.optional(
    v.pipe(v.string(), v.maxLength(11_184_812, "The torrent file is larger than 8 MiB")),
  ),
  paused: v.optional(v.boolean(), false),
});

const torrentSetSchema = v.strictObject({
  ids,
  labels: v.optional(labels),
  seedIdleLimit: v.optional(seedingLimitsSchema.entries.minutes),
  seedIdleMode: v.optional(v.literal(1)),
  seedRatioLimit: v.optional(seedingLimitsSchema.entries.ratio),
  seedRatioMode: v.optional(v.literal(1)),
});

export const rpcRequestSchema = v.variant(
  "method",
  [
    v.strictObject({ method: v.literal("session-get") }),
    v.strictObject({
      arguments: v.optional(
        v.strictObject({
          fields: v.optional(v.pipe(v.array(v.string()), v.maxLength(100))),
          ids: v.optional(ids),
        }),
        {},
      ),
      method: v.literal("torrent-get"),
    }),
    v.strictObject({ arguments: torrentAddSchema, method: v.literal("torrent-add") }),
    v.strictObject({ arguments: torrentSetSchema, method: v.literal("torrent-set") }),
    v.strictObject({
      arguments: v.strictObject({ "delete-local-data": v.optional(v.boolean(), false), ids }),
      method: v.literal("torrent-remove"),
    }),
    v.strictObject({ arguments: v.strictObject({ ids }), method: v.literal("queue-move-top") }),
  ],
  "method name not recognized",
);

export type TorrentAddArguments = v.InferOutput<typeof torrentAddSchema>;
export type TorrentSetArguments = v.InferOutput<typeof torrentSetSchema>;
