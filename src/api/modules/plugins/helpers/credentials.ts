import { Effect, Result } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { problem } from "elysia";

import type { CredentialPluginId } from "../model";
import { parseRss } from "./feeds";

const urlCredential = /^[a-zA-Z][a-zA-Z\d+.-]*:/u;

const credentialPlugins: Record<
  CredentialPluginId,
  { links: string[]; name: string; rejectedHelp: string }
> = {
  c411: {
    links: ["https://c411.org/api/torznab", "https://c411.org/api/torznab/"],
    name: "C411",
    rejectedHelp: "Generate a new key and try again.",
  },
  v3x: {
    links: [
      "https://api.v3x.club/torznab",
      "https://api.v3x.club/torznab/",
      "https://api.v3x.club/torznab/api",
      "https://api.v3x.club/torznab/api/",
    ],
    name: "V3X",
    rejectedHelp: "Check that it has the Torznab scope, or generate a new key.",
  },
};

export function normalizePluginCredential(id: CredentialPluginId, input: string) {
  const value = input.trim();
  if (!urlCredential.test(value)) {
    return value;
  }
  const { links, name } = credentialPlugins[id];
  const url = URL.parse(value);
  const keys = url?.searchParams.getAll("apikey");
  if (
    !(url && links.includes(`${url.origin}${url.pathname}`)) ||
    url.username ||
    url.password ||
    url.hash ||
    keys?.length !== 1 ||
    !keys[0]?.trim()
  ) {
    return problem(400, {
      detail: `Paste your ${name} API key or a Torznab link from ${name} API integrations`,
    });
  }
  return keys[0].trim();
}

export const validatePluginCredential = Effect.fn("Plugins.validateCredentialResponse")(
  function* (options: { id: CredentialPluginId; apiKey: string; endpoint: string }) {
    const { apiKey, endpoint, id } = options;
    const http = HttpClient.withScope(yield* HttpClient.HttpClient);
    const url = new URL(endpoint);
    url.searchParams.set("apikey", apiKey);
    url.searchParams.set("t", "search");
    url.searchParams.set("limit", "1");
    const { name, rejectedHelp } = credentialPlugins[id];
    const request = HttpClientRequest.get(url);
    const fetched = yield* Effect.result(
      http
        .execute(request)
        .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" })),
    );
    if (Result.isFailure(fetched)) {
      return problem(502, {
        detail: `Unable to validate your ${name} API key. Check your connection and try again.`,
      });
    }
    const response = fetched.success;
    if ([401, 403].includes(response.status)) {
      return problem(400, {
        detail: `${name} rejected this API key. ${rejectedHelp}`,
      });
    }
    if (response.status === 429) {
      return problem(429, { detail: `${name} rate limit reached. Try again later.` });
    }
    if (response.status < 200 || response.status >= 300) {
      return problem(502, {
        detail: `Unable to validate your ${name} API key (HTTP ${response.status})`,
      });
    }
    const parsed = yield* Effect.result(
      response.text.pipe(
        Effect.flatMap((text) => parseRss(text, id)),
        Effect.asVoid,
      ),
    );
    if (parsed._tag === "Failure") {
      return problem(502, {
        detail: `Unable to validate your ${name} API key. Check your connection and try again.`,
      });
    }
    return null;
  },
  Effect.scoped,
);
