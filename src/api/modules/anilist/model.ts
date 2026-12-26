import * as v from "valibot";

import { integerInput, numericInput } from "../../lib/validation";
import { draft, listStatus, organization, preferences } from "../automation/model";
import { updateDestinationSchema } from "../destinations/model";

export const mediaParamsSchema = v.strictObject({
  mediaId: v.pipe(numericInput, v.integer(), v.minValue(1)),
});

export const episodeCompletionSchema = v.strictObject({
  accountId: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  completed: v.boolean(),
});

export const episodeParamsSchema = v.strictObject({
  episode: v.pipe(numericInput, v.integer(), v.minValue(1), v.maxValue(10_000)),
  mediaId: v.pipe(numericInput, v.integer(), v.minValue(1)),
});

export const aniListPreferencesSchema = v.strictObject({
  visibleStatuses: v.pipe(
    v.array(listStatus),
    v.maxLength(6),
    v.check((items) => new Set(items).size === items.length, "Items must be unique"),
  ),
});

export const threadPreviewSchema = v.strictObject({
  basePath: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
  statuses: v.pipe(
    v.array(listStatus),
    v.minLength(1),
    v.maxLength(6),
    v.check((items) => new Set(items).size === items.length, "Items must be unique"),
  ),
});

export const enabledSchema = v.strictObject({ enabled: v.boolean() });

export const aniListConfigurationSchema = v.strictObject({
  clientId: v.optional(v.pipe(v.string(), v.maxLength(50))),
  clientSecret: v.optional(v.pipe(v.string(), v.maxLength(4096))),
  redirectUri: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(500),
      v.check((value) => URL.canParse(value), "Enter a valid callback URL"),
    ),
  ),
  userName: v.pipe(v.string(), v.maxLength(100)),
});

export const authorizationCallbackSchema = v.strictObject({
  url: v.pipe(v.string(), v.maxLength(8192)),
});

export const subscriptionSchema = v.strictObject({
  enabled: v.boolean(),
  intervalMinutes: v.pipe(integerInput, v.integer(), v.minValue(5), v.maxValue(1440)),
  organization: v.optional(organization),
  statuses: v.pipe(
    v.array(listStatus),
    v.minLength(1),
    v.maxLength(6),
    v.check((items) => new Set(items).size === items.length, "Items must be unique"),
  ),
  template: draft,
});

export const threadProposalSchema = v.strictObject({
  destinationId: v.nullable(v.string()),
  downloadPath: updateDestinationSchema.entries.downloadPath,
  mediaId: v.pipe(integerInput, v.integer(), v.minValue(1)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
});

export const trackingFormSchema = v.pipe(
  v.strictObject({
    basePath: v.string(),
    custom: v.nullable(preferences),
    mode: v.picklist(["per-anime", "shared"]),
    proposals: v.nullable(v.pipe(v.array(threadProposalSchema), v.maxLength(500))),
    statuses: subscriptionSchema.entries.statuses,
  }),
  v.forward(
    v.partialCheck(
      [["mode"], ["basePath"]],
      (input) =>
        input.mode !== "per-anime" || v.is(threadPreviewSchema.entries.basePath, input.basePath),
      "Enter a root folder of at most 4096 characters",
    ),
    ["basePath"],
  ),
);

export const aniListDateSchema = v.pipe(
  v.strictObject({
    day: v.nullable(v.pipe(integerInput, v.integer(), v.minValue(1), v.maxValue(31))),
    month: v.nullable(v.pipe(integerInput, v.integer(), v.minValue(1), v.maxValue(12))),
    year: v.nullable(v.pipe(integerInput, v.integer(), v.minValue(1), v.maxValue(9999))),
  }),
  v.check((date) => {
    if (date.day === null || date.month === null) {
      return true;
    }
    const value = new Date(0);
    value.setUTCFullYear(date.year ?? 2000, date.month - 1, date.day);
    return value.getUTCMonth() === date.month - 1 && value.getUTCDate() === date.day;
  }, "Enter a valid calendar date"),
);

export const aniListEntrySchema = v.pipe(
  v.strictObject({
    advancedScores: v.optional(
      v.pipe(v.array(v.pipe(numericInput, v.minValue(0), v.maxValue(100))), v.maxLength(100)),
    ),
    completedAt: v.optional(aniListDateSchema),
    customLists: v.optional(
      v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(100))), v.maxLength(100)),
    ),
    hiddenFromStatusLists: v.optional(v.boolean()),
    notes: v.optional(v.pipe(v.string(), v.maxLength(6000))),
    priority: v.optional(v.pipe(integerInput, v.integer(), v.minValue(0), v.maxValue(255))),
    private: v.optional(v.boolean()),
    progress: v.optional(v.pipe(integerInput, v.integer(), v.minValue(0), v.maxValue(10_000))),
    repeat: v.optional(v.pipe(integerInput, v.integer(), v.minValue(0), v.maxValue(1000))),
    score: v.optional(v.pipe(numericInput, v.minValue(0), v.maxValue(100))),
    startedAt: v.optional(aniListDateSchema),
    status: v.optional(listStatus),
  }),
  v.check((body) => Object.keys(body).length > 0, "Choose a field to update"),
);

export type AniListDate = v.InferOutput<typeof aniListDateSchema>;

export type AniListListUpdate = v.InferOutput<typeof aniListEntrySchema>;

export type AniListOrganization = v.InferOutput<typeof organization>;

export type AniListThreadProposal = Extract<
  AniListOrganization,
  { mode: "per-anime" }
>["overrides"][number];

export const notificationCategories = ["all", "airing", "media"] as const;

export const notificationsSchema = v.strictObject({
  category: v.optional(v.picklist(notificationCategories), "all"),
  page: v.optional(v.pipe(numericInput, v.integer(), v.minValue(1), v.maxValue(166)), 1),
});

export type NotificationFilters = v.InferOutput<typeof notificationsSchema>;
