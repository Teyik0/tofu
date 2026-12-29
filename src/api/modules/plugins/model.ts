import * as v from "valibot";

import { integerInput } from "../../lib/validation";

const dailyLimit = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100_000));

export const pluginConfigurationSchema = v.strictObject({
  apiKey: v.optional(v.pipe(v.string(), v.maxLength(4096))),
  dailyLimit: v.optional(v.pipe(integerInput, dailyLimit)),
  enabled: v.boolean(),
});

export const pluginFormSchema = v.strictObject({
  apiKey: pluginConfigurationSchema.entries.apiKey.wrapped,
  dailyLimit: v.pipe(v.string(), v.nonEmpty("Enter a daily call limit"), v.toNumber(), dailyLimit),
});

const sourceUrl = v.pipe(
  v.string(),
  v.trim(),
  v.maxLength(4096),
  v.check((value) => {
    const parsed = URL.parse(value);
    return Boolean(
      parsed &&
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password,
    );
  }, "Enter an HTTP or HTTPS feed URL without username/password credentials"),
);

export const rssSourceSchema = v.strictObject({
  enabled: v.boolean(),
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  url: sourceUrl,
});

export type RssSourceInput = v.InferOutput<typeof rssSourceSchema>;

export const torznabSourceSchema = v.strictObject({
  ...rssSourceSchema.entries,
  apiKey: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(4096))),
});

export type TorznabSourceInput = v.InferOutput<typeof torznabSourceSchema>;

export interface TorznabCapabilities {
  limit: number;
  search: boolean;
  tvParameters: string[] | null;
}

export function customSourceName(id: string) {
  if (id.startsWith("torznab.")) {
    return "Torznab indexer";
  }
  return id.startsWith("rss.") ? "RSS feed" : id;
}

export const pluginCredentialPages = {
  c411: "https://c411.org/user/integrations",
  v3x: "https://v3x.club/settings?tab=integrations",
};

export function isCredentialPlugin(id: string): id is CredentialPluginId {
  return Object.hasOwn(pluginCredentialPages, id);
}

export type SourcePluginId = string;

export type PluginId = SourcePluginId | "anilist" | "transmission";

export type CredentialPluginId = keyof typeof pluginCredentialPages;

export interface StoredPlugin extends Omit<PluginState, "source"> {
  apiKey: string;
  callsDay: string;
  capabilities?: TorznabCapabilities;
  removed?: boolean;
  rssUrl?: string;
  torznabUrl?: string;
}

export interface PluginState {
  callsToday: number;
  checkedAt: number | null;
  dailyLimit: number;
  description: string;
  enabled: boolean;
  error: string | null;
  hasApiKey: boolean;
  id: PluginId;
  name: string;
  source: boolean;
}

export type PluginConfiguration = v.InferOutput<typeof pluginConfigurationSchema>;
