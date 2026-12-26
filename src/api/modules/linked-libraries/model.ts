import * as v from "valibot";

export const availabilityQuerySchema = v.strictObject({
  episodeOffset: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0)))),
  episodes: v.pipe(v.array(v.pipe(v.number(), v.integer(), v.minValue(0))), v.maxLength(500)),
  infoHashes: v.pipe(v.array(v.pipe(v.string(), v.maxLength(64))), v.maxLength(500)),
  key: v.pipe(v.string(), v.maxLength(128)),
  part: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1)))),
  season: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  titles: v.pipe(v.array(v.pipe(v.string(), v.maxLength(300))), v.minLength(1), v.maxLength(12)),
});

/** Sent by a linked server: one batch per anime, never one request per episode card. */
export const availabilityBatchSchema = v.strictObject({
  queries: v.pipe(v.array(availabilityQuerySchema), v.maxLength(20)),
});

/** Sent by this server's AniList UI; `mediaId` lets the server build the search plan itself. */
export const linkedAvailabilitySchema = v.strictObject({
  ...availabilityQuerySchema.entries,
  mediaId: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
});

export const linkServerSchema = v.strictObject({
  address: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)),
  code: v.optional(v.pipe(v.string(), v.maxLength(32))),
  label: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  secret: v.optional(v.pipe(v.string(), v.maxLength(64))),
});

export const linkedPlaySchema = v.strictObject({
  fileIndex: v.pipe(v.number(), v.integer(), v.minValue(0)),
  torrentId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
});

export const linkedPlaybackRevokeSchema = v.strictObject({
  playbackId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
});
