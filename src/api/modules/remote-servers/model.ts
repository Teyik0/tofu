import * as v from "valibot";

export const nativeServerActionSchema = v.strictObject({
  action: v.union([
    v.literal("discover"),
    v.literal("pair"),
    v.literal("open"),
    v.literal("reconnect"),
    v.literal("disconnect"),
    v.literal("forget"),
    v.literal("save-server"),
  ]),
  address: v.optional(v.pipe(v.string(), v.maxLength(4096))),
  alias: v.optional(v.pipe(v.string(), v.maxLength(64))),
  code: v.optional(v.pipe(v.string(), v.maxLength(32))),
  id: v.optional(v.pipe(v.string(), v.maxLength(36))),
  label: v.optional(v.pipe(v.string(), v.maxLength(64))),
  origins: v.optional(v.pipe(v.string(), v.maxLength(8192))),
  temporary: v.optional(v.boolean()),
});

export type NativeServerAction = v.InferOutput<typeof nativeServerActionSchema>;
