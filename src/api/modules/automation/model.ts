import * as v from "valibot";

import { integerInput } from "../../lib/validation";
import type { FeedRelease } from "../discovery/model";
import type { PluginState } from "../plugins/model";

export const source = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(128),
  v.regex(/^[a-z0-9][a-z0-9._-]*$/u),
);
export const listStatus = v.union([
  v.literal("CURRENT"),
  v.literal("PLANNING"),
  v.literal("COMPLETED"),
  v.literal("PAUSED"),
  v.literal("DROPPED"),
  v.literal("REPEATING"),
]);
export const organization = v.union([
  v.strictObject({ mode: v.literal("shared") }),
  v.strictObject({
    basePath: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
    mode: v.literal("per-anime"),
    overrides: v.pipe(
      v.array(
        v.strictObject({
          destinationId: v.union([v.string(), v.null()]),
          downloadPath: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
          mediaId: v.pipe(integerInput, v.integer(), v.minValue(1)),
          name: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
        }),
      ),
      v.maxLength(500),
    ),
  }),
]);
export const language = v.union([v.literal("VF"), v.literal("VOSTFR"), v.literal("MULTI")]);
export const criteria = v.pipe(
  v.array(
    v.union([
      v.literal("language"),
      v.literal("resolution"),
      v.literal("source"),
      v.literal("codec"),
    ]),
  ),
  v.minLength(4),
  v.maxLength(4),
  v.check((items) => new Set(items).size === items.length, "Items must be unique"),
);
export const preferences = v.strictObject({
  automatic: v.boolean(),
  codecs: v.pipe(
    v.array(v.pipe(v.string(), v.maxLength(20))),
    v.maxLength(6),
    v.check((items) => new Set(items).size === items.length, "Items must be unique"),
  ),
  deleteReplacedFiles: v.boolean(),
  excludePacks: v.boolean(),
  intervalMinutes: v.pipe(integerInput, v.integer(), v.minValue(1), v.maxValue(1440)),
  languages: v.pipe(
    v.array(language),
    v.maxLength(3),
    v.check((items) => new Set(items).size === items.length, "Items must be unique"),
  ),
  paused: v.boolean(),
  priority: criteria,
  resolutions: v.pipe(
    v.array(v.pipe(v.string(), v.maxLength(10))),
    v.maxLength(6),
    v.check((items) => new Set(items).size === items.length, "Items must be unique"),
  ),
  sources: v.pipe(
    v.array(source),
    v.minLength(1),
    v.maxLength(32),
    v.check((items) => new Set(items).size === items.length, "Items must be unique"),
  ),
  waitMinutes: v.pipe(integerInput, v.integer(), v.minValue(0), v.maxValue(1440)),
});
export const draft = v.pipe(
  v.strictObject({
    afterEpisode: v.optional(v.pipe(integerInput, v.integer(), v.minValue(0), v.maxValue(10_000))),
    aliases: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(500))), v.maxLength(30))),
    anilistId: v.optional(v.pipe(integerInput, v.integer(), v.minValue(1))),
    automatic: v.boolean(),
    codecs: v.pipe(v.array(v.pipe(v.string(), v.maxLength(20))), v.maxLength(6)),
    deleteReplacedFiles: v.optional(v.boolean()),
    destinationId: v.string(),
    enabled: v.boolean(),
    episodeCount: v.optional(v.pipe(integerInput, v.integer(), v.minValue(1))),
    excludePacks: v.boolean(),
    includeExisting: v.boolean(),
    intervalMinutes: v.pipe(integerInput, v.integer(), v.minValue(1), v.maxValue(1440)),
    languages: v.pipe(v.array(language), v.maxLength(3)),
    matchMode: v.union([v.literal("exact"), v.literal("pattern")]),
    paused: v.boolean(),
    priority: criteria,
    query: v.pipe(v.string(), v.minLength(1), v.maxLength(2000)),
    resolutions: v.pipe(v.array(v.pipe(v.string(), v.maxLength(10))), v.maxLength(6)),
    season: v.union([v.pipe(integerInput, v.integer(), v.minValue(0), v.maxValue(1000)), v.null()]),
    sources: v.pipe(
      v.array(source),
      v.minLength(1),
      v.maxLength(32),
      v.check((items) => new Set(items).size === items.length, "Items must be unique"),
    ),
    title: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
    waitMinutes: v.pipe(integerInput, v.integer(), v.minValue(0), v.maxValue(1440)),
  }),
  v.forward(
    v.partialCheck(
      [["matchMode"], ["title"]],
      (input) => input.matchMode !== "pattern" || input.title.length <= 256,
      "Patterns must contain at most 256 characters",
    ),
    ["title"],
  ),
);

export interface AutomationState {
  automations: AutomationRule[];
  decisions: AutomationDecision[];
  plugins: PluginState[];
  preferences: AutomationPreferences;
  updatedAt: number;
}

/** Defaults copied into every new rule; each rule can still override them. */
export type AutomationPreferences = v.InferOutput<typeof preferences>;

export type AutomationCriterion = v.InferOutput<typeof criteria>[number];

export type AutomationDraft = v.InferOutput<typeof draft>;

export interface AutomationRule extends AutomationDraft {
  createdAt: number;
  error: string | null;
  executorId?: string;
  id: string;
  key?: string;
  lastRunAt: number | null;
  nextRunAt: number | null;
  ownerId?: string;
  revision: number;
  status: "active" | "paused" | "source-disabled" | "running" | "error";
}

export interface AutomationDecision {
  approved?: boolean;
  automationId: string;
  contentKey: string;
  createdAt: number;
  deadline: number | null;
  id: string;
  probability: number | null;
  reason: string;
  release: FeedRelease;
  status: "waiting" | "review" | "adding" | "added" | "ignored" | "error";
  supersedes?: { release: FeedRelease; torrentId: string } | null;
  torrentId: string | null;
}

export const interpretationSchema = v.strictObject({
  destinationId: v.string(),
  query: v.pipe(v.string(), v.minLength(1), v.maxLength(2000)),
});
