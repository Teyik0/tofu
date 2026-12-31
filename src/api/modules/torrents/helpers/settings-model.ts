import * as v from "valibot";

import { integerInput } from "../../../lib/validation";
import type { TorrentNetworkConfig } from "./network-model";
import { torrentNetworkSchema } from "./network-model";

const bandwidthLimit = v.pipe(v.number(), v.integer(), v.minValue(-1));
const seedingLimit = v.pipe(
  v.number(),
  v.minValue(-1),
  v.check((value) => value === -1 || value >= 0, "Use -1 for unlimited or a nonnegative limit"),
);

export const queueSchema = v.strictObject({
  enabled: v.boolean(),
  maxActive: v.pipe(v.number(), v.integer(), v.minValue(-1), v.maxValue(10_000)),
  maxDownloads: v.pipe(v.number(), v.integer(), v.minValue(-1), v.maxValue(10_000)),
  maxSeeds: v.pipe(v.number(), v.integer(), v.minValue(-1), v.maxValue(10_000)),
});

const seedingAction = v.picklist(["pause", "remove"]);

export const seedingLimitsSchema = v.strictObject({
  action: v.optional(seedingAction, "pause"),
  inactiveMinutes: v.pipe(seedingLimit, v.maxValue(10_000_000)),
  minutes: v.pipe(seedingLimit, v.maxValue(10_000_000)),
  ratio: v.pipe(seedingLimit, v.maxValue(1_000_000)),
});

export const seedingRuleSchema = v.strictObject({
  action: v.optional(v.nullable(seedingAction), null),
  inactiveMinutes: v.nullable(seedingLimitsSchema.entries.inactiveMinutes),
  minutes: v.nullable(seedingLimitsSchema.entries.minutes),
  ratio: v.nullable(seedingLimitsSchema.entries.ratio),
});

export const trackerHostSchema = v.pipe(
  v.string(),
  v.trim(),
  v.toLowerCase(),
  v.maxLength(253),
  v.regex(
    /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*$/u,
    "Enter a host name only, such as tracker.example.org",
  ),
);

export const trackerSeedingSchema = v.pipe(
  v.array(v.strictObject({ host: trackerHostSchema, limits: seedingRuleSchema })),
  v.maxLength(100),
  v.check(
    (rules) => new Set(rules.map(({ host }) => host)).size === rules.length,
    "Each tracker can have one rule",
  ),
);

const clockTime = v.pipe(v.string(), v.regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u));
export const alternateSpeedSchema = v.strictObject({
  days: v.pipe(
    v.array(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(6))),
    v.maxLength(7),
  ),
  downloadLimit: bandwidthLimit,
  enabled: v.boolean(),
  end: clockTime,
  scheduleEnabled: v.boolean(),
  start: clockTime,
  uploadLimit: bandwidthLimit,
});

export const settingsSchema = v.strictObject({
  alternateSpeed: v.optional(alternateSpeedSchema),
  clearProxyPassword: v.optional(v.boolean()),
  deleteTorrentFileAfterAdd: v.optional(v.boolean()),
  downloadLimit: v.pipe(integerInput, bandwidthLimit),
  downloadPath: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
  incompletePath: v.optional(v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(4096)))),
  moveFiles: v.optional(v.boolean()),
  network: v.optional(torrentNetworkSchema),
  notifyOnCompletion: v.optional(v.boolean()),
  queue: v.optional(queueSchema),
  runInBackground: v.optional(v.boolean()),
  seeding: v.optional(seedingLimitsSchema),
  seedingConnectionMode: v.optional(v.union([v.literal("balanced"), v.literal("incoming-only")])),
  theme: v.optional(v.union([v.literal("system"), v.literal("light"), v.literal("dark")])),
  trackerSeeding: v.optional(trackerSeedingSchema),
  uploadLimit: v.pipe(integerInput, bandwidthLimit),
});

export const settingsPatchSchema = v.pipe(
  v.partial(settingsSchema),
  v.check(
    (settings) => settings.moveFiles === undefined || settings.downloadPath !== undefined,
    "A download folder is required when moveFiles is provided",
  ),
);

export const bandwidthInputSchema = v.union([
  v.pipe(
    v.literal(""),
    v.transform(() => -1),
  ),
  v.pipe(
    v.string(),
    v.toNumber(),
    v.minValue(0),
    v.transform((value) => Math.round(value * 1024)),
    bandwidthLimit,
  ),
]);

export interface Settings {
  alternateSpeed: v.InferOutput<typeof alternateSpeedSchema>;
  deleteTorrentFileAfterAdd: boolean;
  downloadLimit: number;
  downloadPath: string;
  incompletePath: string | null;
  network?: TorrentNetworkConfig;
  networkHasProxyPassword?: boolean;
  notifyOnCompletion: boolean;
  queue: v.InferOutput<typeof queueSchema>;
  runInBackground: boolean;
  seeding: v.InferOutput<typeof seedingLimitsSchema>;
  seedingConnectionMode: SeedingConnectionMode;
  theme: ThemePreference;
  trackerSeeding: v.InferOutput<typeof trackerSeedingSchema>;
  uploadLimit: number;
}

export type SeedingRule = v.InferOutput<typeof seedingRuleSchema>;

export const unsetSeedingRule: SeedingRule = {
  action: null,
  inactiveMinutes: null,
  minutes: null,
  ratio: null,
};

export type SettingsInput = v.InferOutput<typeof settingsPatchSchema>;

export type ThemePreference = NonNullable<SettingsInput["theme"]>;

export type SeedingConnectionMode = NonNullable<SettingsInput["seedingConnectionMode"]>;
