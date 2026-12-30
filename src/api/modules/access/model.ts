import * as v from "valibot";

const role = v.union([v.literal("playback"), v.literal("management"), v.literal("administration")]);
const label = v.pipe(v.string(), v.minLength(1), v.maxLength(64));

export const pairSchema = v.strictObject({
  code: v.optional(v.pipe(v.string(), v.maxLength(32))),
  kind: v.union([v.literal("browser"), v.literal("desktop"), v.literal("server")]),
  label,
  nonce: v.pipe(v.string(), v.minLength(22), v.maxLength(64)),
  /** Describes the invitation without redeeming it. */
  preview: v.optional(v.boolean()),
  secret: v.optional(v.pipe(v.string(), v.maxLength(64))),
});

export const invitationSchema = v.strictObject({
  canDeleteFiles: v.boolean(),
  expiresInMinutes: v.pipe(v.number(), v.integer(), v.minValue(5), v.maxValue(1440)),
  label,
  profileId: v.optional(v.pipe(v.string(), v.maxLength(64))),
  role,
});

export const assistantSchema = v.strictObject({ canDeleteFiles: v.boolean(), label, role });

export const downloaderSchema = v.strictObject({
  canDeleteFiles: v.boolean(),
  userName: v.pipe(
    v.string(),
    v.trim(),
    v.minLength(1, "Enter a user name"),
    v.maxLength(64),
    v.regex(/^[!-9;-~]+$/u, "Use letters, digits and symbols, without spaces or colons"),
  ),
});

export const deviceChangeSchema = v.strictObject({
  canDeleteFiles: v.optional(v.boolean()),
  label: v.optional(label),
  profileId: v.optional(v.pipe(v.string(), v.maxLength(64))),
  role: v.optional(role),
});

export type DeviceRole = v.InferOutput<typeof role>;

/** server: another Tofu server using this one as a playback source for its own AniList. */
export type DeviceKind = v.InferOutput<typeof pairSchema>["kind"] | "assistant" | "downloader";

/**
 * browser: cookie of a browser device; native: desktop bearer credential; window: desktop WebView
 * cookie; link: bearer credential of a linked server.
 */
export type SessionKind = "browser" | "native" | "window" | "link" | "mcp" | "rpc";

export const sessionTransferSchema = v.strictObject({
  secret: v.pipe(v.string(), v.minLength(43), v.maxLength(43)),
});

export const reconnectionSchema = v.strictObject({
  origin: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
});
export const reconnectionClaimSchema = v.strictObject({
  browserSecret: v.pipe(v.string(), v.minLength(43), v.maxLength(43)),
  label,
  secret: v.pipe(v.string(), v.minLength(43), v.maxLength(43)),
});
export const reconnectionCompleteSchema = v.strictObject({
  browserSecret: v.pipe(v.string(), v.minLength(43), v.maxLength(43)),
  id: v.pipe(v.string(), v.minLength(36), v.maxLength(36)),
});
export const reconnectionDecisionSchema = v.strictObject({
  approve: v.boolean(),
  code: v.pipe(v.string(), v.maxLength(9)),
});

/**
 * A change to one exposure, named by `transport`. Exposures are independent: turning one off
 * keeps the others. Local network fields change only with the local network exposure.
 */
export const connectionsUpdateSchema = v.strictObject({
  enabled: v.boolean(),
  lanHostnames: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(253))), v.maxLength(8))),
  /** Public local network HTTPS port; distinct from Tofu's own loopback port. */
  lanPort: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65_535))),
  proxyOrigin: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(2048)))),
  tailscaleMode: v.optional(v.union([v.literal("embedded"), v.literal("system")])),
  transport: v.union([v.literal("tailscale"), v.literal("proxy"), v.literal("lan")]),
  trustedProxies: v.optional(
    v.pipe(
      v.array(v.union([v.pipe(v.string(), v.ipv4()), v.pipe(v.string(), v.ipv6())])),
      v.maxLength(16),
    ),
  ),
});

export type ConnectionsUpdate = v.InferOutput<typeof connectionsUpdateSchema>;
