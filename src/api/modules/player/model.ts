import * as v from "valibot";

export const mediaLinkSchema = v.strictObject({
  fileIndex: v.pipe(v.number(), v.integer(), v.minValue(0)),
  torrentId: v.pipe(v.string(), v.maxLength(64)),
});

export const mediaLinkRevokeSchema = v.strictObject({ id: v.pipe(v.string(), v.maxLength(64)) });

// A local file `<infohash>:<file index>:<length>`, or the same prefixed by a linked server ID.
export const mediaKeyParamsSchema = v.strictObject({
  mediaKey: v.pipe(
    v.string(),
    v.maxLength(200),
    v.regex(/^(?:remote:[0-9a-f-]{36}:)?[0-9a-f]{40}:\d+:\d+$/u),
  ),
});

export const positionSchema = v.strictObject({
  duration: v.pipe(v.number(), v.minValue(0)),
  position: v.pipe(v.number(), v.minValue(0)),
  sequence: v.pipe(v.number(), v.integer(), v.minValue(0)),
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
});

export type PositionInput = v.InferOutput<typeof positionSchema>;
