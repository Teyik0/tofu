import { Effect, Result, Schema, Stream } from "effect";
import type { HttpClientResponse } from "effect/http";
import { FetchHttpClient, HttpClient } from "effect/http";
import { ElysiaStatus, problem } from "elysia";

import type { StoredPlugin, TorznabCapabilities, TorznabSourceInput } from "../model";
import { parseRss, parseXml } from "./feeds";

const seasonMarker = /\bS(?<season>\d{1,3})(?:E(?<episode>\d{1,4}))?\b/iu;
const repeatedSpaces = /\s+/gu;
const apiPath = /\/api\/?$/u;
const trailingSlash = /\/$/u;
const queryParameters = ["apikey", "cat", "ep", "extended", "limit", "offset", "q", "season", "t"];
const responseLimit = 8 * 1024 * 1024;
const longestPauseMs = 3_600_000;
const defaultTvParameters = ["q", "season", "ep"];

const searchMode = Schema.optional(
  Schema.Struct({
    "@available": Schema.optional(Schema.String),
    "@supportedParams": Schema.optional(Schema.String),
  }),
);
const decodeCapabilities = Schema.decodeUnknownEffect(
  Schema.Struct({
    caps: Schema.Struct({
      limits: Schema.optional(
        Schema.Union([
          Schema.Struct({ "@max": Schema.optional(Schema.String) }),
          Schema.Literal(""),
        ]),
      ),
      searching: Schema.optional(
        Schema.Union([
          Schema.Struct({ search: searchMode, "tv-search": searchMode }),
          Schema.Literal(""),
        ]),
      ),
    }),
  }),
);
const decodeError = Schema.decodeUnknownEffect(
  Schema.Struct({
    error: Schema.Struct({
      "@code": Schema.optional(Schema.String),
      "@description": Schema.optional(Schema.String),
    }),
  }),
);

export function splitSeries(query: string) {
  const marker = query.match(seasonMarker);
  const title = query.replace(seasonMarker, " ").replace(repeatedSpaces, " ").trim();
  if (!(marker?.groups?.season && title)) {
    return null;
  }
  const { episode, season } = marker.groups;
  return { episode: episode ? Number(episode) : null, season: Number(season), title };
}

export function paddedSeasons(query: string) {
  return query.replace(
    seasonMarker,
    (_match, season: string, episode?: string) =>
      `S${season.padStart(2, "0")}${episode ? `E${episode.padStart(2, "0")}` : ""}`,
  );
}

export const readBounded = Effect.fn("Torznab.readBounded")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const body = yield* Stream.runFoldEffect(
    response.stream,
    () => ({ chunks: [] as Uint8Array[], length: 0 }),
    (previous, chunk) => {
      if (previous.length + chunk.byteLength > responseLimit) {
        return Effect.fail(new Error("The response exceeds 8 MiB"));
      }
      previous.chunks.push(chunk);
      previous.length += chunk.byteLength;
      return Effect.succeed(previous);
    },
  );
  return Buffer.concat(body.chunks);
});

function torznabAddress(input: Pick<TorznabSourceInput, "apiKey" | "url">) {
  const url = new URL(input.url);
  const apiKey = input.apiKey?.trim() || url.searchParams.get("apikey")?.trim() || "";
  for (const name of queryParameters) {
    url.searchParams.delete(name);
  }
  if (url.searchParams.size > 0) {
    return problem(400, {
      detail: "Paste only the Torznab address of the indexer, without extra parameters",
    });
  }
  return { apiKey, url: `${url.origin}${url.pathname}` };
}

function sameTorznabAddress(current: string | undefined, next: string) {
  const base = (address: string) => address.replace(apiPath, "").replace(trailingSlash, "");
  return current !== undefined && base(current) === base(next);
}

export function torznabAccess(input: TorznabSourceInput, current: StoredPlugin | undefined) {
  const address = torznabAddress(input);
  if (address instanceof ElysiaStatus) {
    return address;
  }
  const storedKey = current?.apiKey ?? "";
  const sameAddress = sameTorznabAddress(current?.torznabUrl, address.url);
  if (storedKey && !address.apiKey && !sameAddress) {
    return problem(400, { detail: "Enter the API key again when you change the address" });
  }
  const apiKey = address.apiKey || storedKey;
  const unchanged = sameAddress && apiKey === storedKey;
  return {
    apiKey,
    known:
      unchanged && current?.torznabUrl && current.capabilities
        ? { capabilities: current.capabilities, url: current.torznabUrl }
        : null,
    url: address.url,
  };
}

export function torznabQuery(query: string, capabilities: TorznabCapabilities) {
  const parameters: Record<string, string> = {
    extended: "1",
    limit: String(Math.min(100, capabilities.limit)),
    t: "search",
  };
  const { tvParameters } = capabilities;
  const series = splitSeries(query);
  const required = series?.episode === null ? ["q", "season"] : defaultTvParameters;
  if (series && tvParameters && required.every((name) => tvParameters.includes(name))) {
    return {
      ...parameters,
      q: series.title,
      season: String(series.season),
      t: "tvsearch",
      ...(series.episode === null ? {} : { ep: String(series.episode) }),
    };
  }
  if (!capabilities.search && tvParameters) {
    parameters.t = "tvsearch";
  }
  return query.trim() ? { ...parameters, q: paddedSeasons(query) } : parameters;
}

function retryDelay(header: string | undefined) {
  const seconds = Number(header);
  return Math.min(
    Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 60_000,
    longestPauseMs,
  );
}

function describe(description: string | undefined, apiKey: string) {
  if (!description) {
    return "";
  }
  const redacted = apiKey
    ? description.replaceAll(apiKey, "…").replaceAll(encodeURIComponent(apiKey), "…")
    : description;
  return `: ${redacted.replace(repeatedSpaces, " ").slice(0, 200)}`;
}

function rejectedKey() {
  return problem(400, { detail: "The indexer rejected the API key. Check it and try again." });
}

function rateLimited(pause: (milliseconds: number) => void, header: string | undefined) {
  pause(retryDelay(header));
  return problem(429, {
    detail: "The indexer's request limit was reached. Tofu tries again later.",
  });
}

const requestDocument = Effect.fn("Torznab.requestDocument")(function* (
  source: { apiKey: string; url: string },
  parameters: Record<string, string>,
  pause: (milliseconds: number) => void,
) {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const url = new URL(source.url);
  for (const [name, value] of Object.entries(parameters)) {
    url.searchParams.set(name, value);
  }
  if (source.apiKey) {
    url.searchParams.set("apikey", source.apiKey);
  }
  const fetched = yield* Effect.result(
    Effect.gen(function* () {
      const response = yield* http.get(url);
      return { body: (yield* readBounded(response)).toString("utf8"), response };
    }).pipe(Effect.timeout("30 seconds")),
  );
  if (Result.isFailure(fetched)) {
    return problem(504, {
      detail: "The indexer did not answer. Check its address and that it is running.",
    });
  }
  const { body, response } = fetched.success;
  const document = yield* Effect.result(
    Effect.try(() => parseXml(body)).pipe(Effect.flatMap(decodeError)),
  );
  const retryAfter = response.headers["retry-after"];
  if (Result.isSuccess(document)) {
    const { "@code": code = "", "@description": description } = document.success.error;
    if (["100", "101", "102"].includes(code)) {
      return rejectedKey();
    }
    if (code === "500" || response.status === 429) {
      return rateLimited(pause, retryAfter);
    }
    return problem(502, {
      detail: `The indexer refused the request${describe(description, source.apiKey)}`,
    });
  }
  if (response.status === 401 || response.status === 403) {
    return rejectedKey();
  }
  if (response.status === 429) {
    return rateLimited(pause, retryAfter);
  }
  if (response.status < 200 || response.status >= 300) {
    return problem(502, { detail: `Source unavailable (HTTP ${response.status})` });
  }
  return body;
}, Effect.scoped);

export const searchTorznab = Effect.fn("Torznab.search")(function* (
  source: { apiKey: string; id: string; url: string },
  parameters: Record<string, string>,
  pause: (milliseconds: number) => void,
) {
  const body = yield* requestDocument(source, parameters, pause);
  if (body instanceof ElysiaStatus) {
    return body;
  }
  const releases = yield* Effect.result(parseRss(body, source.id));
  if (Result.isFailure(releases)) {
    return problem(502, { detail: "The indexer's answer is not a Torznab feed" });
  }
  return releases.success.map((release) => ({
    ...release,
    id: Bun.SHA256.hash(release.id, "hex"),
    privateDownload: true,
  }));
});

const readCapabilities = Effect.fn("Torznab.readCapabilities")(function* (
  source: { apiKey: string; url: string },
  pause: (milliseconds: number) => void,
) {
  const body = yield* requestDocument(source, { t: "caps" }, pause);
  if (body instanceof ElysiaStatus) {
    return body;
  }
  const decoded = yield* Effect.result(
    Effect.try(() => parseXml(body)).pipe(Effect.flatMap(decodeCapabilities)),
  );
  if (Result.isFailure(decoded)) {
    return problem(502, {
      detail: "This address is not a Torznab indexer. Copy the Torznab address from its settings.",
    });
  }
  const { limits, searching } = decoded.success.caps;
  const search = searching ? searching.search : undefined;
  const tvSearch = searching ? searching["tv-search"] : undefined;
  const maximum = Number(limits ? limits["@max"] : undefined);
  return {
    limit: Number.isInteger(maximum) && maximum > 0 ? maximum : 100,
    search: search?.["@available"] !== "no",
    tvParameters:
      tvSearch?.["@available"] === "yes"
        ? (tvSearch["@supportedParams"]?.split(",").map((name) => name.trim()) ??
          defaultTvParameters)
        : null,
  } satisfies TorznabCapabilities;
});

export const inspectTorznab = Effect.fn("Torznab.inspect")(function* (
  source: { apiKey: string; id: string; url: string },
  pause: (milliseconds: number) => void,
) {
  let { url } = source;
  let capabilities = yield* readCapabilities({ ...source, url }, pause);
  if (capabilities instanceof ElysiaStatus && capabilities.status === 502 && !apiPath.test(url)) {
    const nested = `${url.replace(trailingSlash, "")}/api`;
    const retried = yield* readCapabilities({ ...source, url: nested }, pause);
    if (!(retried instanceof ElysiaStatus && retried.status === 502)) {
      capabilities = retried;
      url = nested;
    }
  }
  if (capabilities instanceof ElysiaStatus) {
    return capabilities;
  }
  const latest = yield* searchTorznab(
    { ...source, url },
    { ...torznabQuery("", capabilities), limit: "1" },
    pause,
  );
  return latest instanceof ElysiaStatus ? latest : { capabilities, url };
});

export const downloadFromIndexer = Effect.fn("Torznab.download")(function* (
  downloadUrl: string,
  indexerUrl: string,
) {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const { origin } = new URL(indexerUrl);
  let url = new URL(downloadUrl);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (url.protocol === "magnet:" || url.origin !== origin) {
      return url.href;
    }
    const response = yield* http
      .get(url)
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
    const { location } = response.headers;
    if (response.status >= 300 && response.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      return problem(502, {
        detail: `The indexer could not provide the torrent file (HTTP ${response.status})`,
      });
    }
    return yield* readBounded(response);
  }
  return problem(502, { detail: "The indexer redirected the torrent download too many times" });
}, Effect.scoped);
