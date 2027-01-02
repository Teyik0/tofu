import { Schema } from "effect";

const sharingConfigSchema = Schema.Struct({
  lan: Schema.Struct({
    enabled: Schema.Boolean,
    hostnames: Schema.Array(Schema.String).pipe(Schema.mutable),
    port: Schema.Number,
  }),
  proxy: Schema.Struct({
    enabled: Schema.Boolean,
    origin: Schema.NullOr(Schema.String),
    trustedProxies: Schema.Array(Schema.String).pipe(Schema.mutable),
  }),
  tailscale: Schema.Struct({
    enabled: Schema.Boolean,
    mode: Schema.Literals(["embedded", "system"]),
    origin: Schema.NullOr(Schema.String),
    serveOwned: Schema.Boolean,
  }),
});
/** Mutable at the top level so a change can replace one exposure. */
export type SharingConfig = {
  -readonly [Key in keyof typeof sharingConfigSchema.Type]: (typeof sharingConfigSchema.Type)[Key];
};
const legacyConfigSchema = Schema.Struct({
  enabled: Schema.Boolean,
  lanHostnames: Schema.optional(Schema.Array(Schema.String).pipe(Schema.mutable)),
  port: Schema.Number,
  proxyOrigin: Schema.NullOr(Schema.String),
  tailscaleMode: Schema.optional(Schema.Literals(["embedded", "system"])),
  tailscaleOrigin: Schema.NullOr(Schema.String),
  tailscaleServeOwned: Schema.optional(Schema.Boolean),
  transport: Schema.Literals(["lan", "tailscale", "proxy"]),
  trustedProxies: Schema.optional(Schema.Array(Schema.String).pipe(Schema.mutable)),
});
export const decodeSharingConfig = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Union([sharingConfigSchema, legacyConfigSchema])),
);
export const decodePendingChange = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ config: sharingConfigSchema, serveIntent: Schema.Boolean }),
      Schema.Struct({ config: legacyConfigSchema }),
    ]),
  ),
);
