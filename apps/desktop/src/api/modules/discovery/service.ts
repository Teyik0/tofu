import { inArray, sql } from "drizzle-orm";
import { Context, Effect, Layer, Result } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ElysiaStatus, problem } from "elysia";

import { automationReleases } from "../../../db/schema";
import { Database } from "../../lib/db";
import { providers } from "../../lib/providers";
import { normalizeTitle } from "../../lib/title";
import { publicRelease } from "../plugins/helpers/releases";
import type { SourcePluginId } from "../plugins/model";
import { Plugins } from "../plugins/service";
import { invalidMetainfo, parseMetainfo } from "../torrents/helpers/metainfo";
import { TorrentClient } from "../torrents/service";
import type { AnimeMapping } from "./helpers/anime-mapping";
import { animeMappingSchema } from "./helpers/anime-mapping";
import { decodeRelease } from "./helpers/persistence";
import type { DiscoveryResult, DiscoverySearch, FeedRelease } from "./model";

export class Discovery extends Context.Service<Discovery, Effect.Success<typeof make>>()(
  "tofu/discovery",
) {}

const MAX_CACHED_RELEASES = 10_000;
const combinedEpisode = /\bs(?<season>\d{1,3})\s*e(?<episode>\d{1,4})\b/giu;
const seasonNumber =
  /\b(?:saison|season|s)\s*(?<prefixed>\d{1,3})\b|\b(?<ordinal>\d{1,3})(?:st|nd|rd|th)\s+season\b/giu;
const episodeNumber = /(?<![\p{L}\p{N}])(?:[eé]pisode|[eé]p|e)\s*(?<episode>\d{1,4})\b/giu;
const requestPrefix =
  /^(?:cherche(?:r)?|recherche(?:r)?|trouve(?:r)?|search|find)\s+(?:(?:les?\s+)?(?:[eé]pisodes?\s+)?(?:de\s+|d['’]))?/iu;
const spaces = /\s+/gu;
export function classicDiscovery(query: string): DiscoverySearch {
  return {
    aliases: [],
    episode: null,
    queries: [query],
    resolved: false,
    season: null,
    title: query.trim(),
    warning: null,
  };
}

export function matchesClassicDiscovery(query: string, release: FeedRelease) {
  const title = ` ${normalizeTitle(release.title)} `;
  const terms = normalizeTitle(query).split(" ").filter(Boolean);
  return terms.length > 0 && terms.every((term) => title.includes(` ${term} `));
}

export function parseDiscovery(query: string): DiscoverySearch {
  let season: number | null = null;
  let episode: number | null = null;
  const title = query
    .replace(combinedEpisode, (_match, s: string, e: string) => {
      season = Number(s);
      episode = Number(e);
      return " ";
    })
    .replace(seasonNumber, (_match, first: string | undefined, second: string | undefined) => {
      season = Number(first ?? second);
      return " ";
    })
    .replace(episodeNumber, (_match, e: string) => {
      episode = Number(e);
      return " ";
    })
    .replace(requestPrefix, "")
    .replace(spaces, " ")
    .trim();
  return {
    aliases: title ? [title] : [],
    episode,
    queries: [],
    resolved: false,
    season,
    title,
    warning: null,
  };
}

const make = Effect.gen(function* () {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const decodeMapping = HttpClientResponse.schemaBodyJson(animeMappingSchema);
  const db = yield* Database;
  const plugins = yield* Plugins;
  const engine = yield* TorrentClient;

  const serviceLifecycle: { closed: boolean } = { closed: false };
  const serviceReleases = new Map<string, FeedRelease>();
  const serviceMappings = new Map<
    number,
    { expires: number; operation: Effect.Effect<AnimeMapping | null> }
  >();
  const serviceAnimeMapping = Effect.fn("Discovery.animeMapping")(function* (mediaId: number) {
    const cached = serviceMappings.get(mediaId);
    if (cached && cached.expires > Date.now()) {
      return yield* cached.operation;
    }
    const operation = yield* Effect.cached(
      Effect.gen(function* () {
        const fetched = yield* Effect.result(
          Effect.gen(function* () {
            const response = yield* http.get(`${providers.aniZip}?anilist_id=${mediaId}`);
            if (response.status !== 200) {
              return null;
            }
            const mapping = yield* decodeMapping(response);
            return mapping.mappings.anilist_id === mediaId ? mapping : null;
          }).pipe(Effect.scoped, Effect.timeout(5000)),
        );
        const mapping = Result.isSuccess(fetched) ? fetched.success : null;
        const entry = serviceMappings.get(mediaId);
        if (entry) {
          entry.expires = Date.now() + (mapping ? 3_600_000 : 60_000);
        }
        return mapping;
      }),
    );
    if (serviceMappings.size >= 100) {
      serviceMappings.clear();
    }
    serviceMappings.set(mediaId, { expires: Date.now() + 5000, operation });
    return yield* operation;
  });
  const serviceAdditions = new Map<string, ReturnType<typeof serviceDownloadRelease>>();
  function serviceCachedReleases() {
    return structuredClone([...serviceReleases.values()]);
  }
  /** Keeps the most recently seen releases; older ones must be searched again to be added. */
  function servicePruneReleases() {
    const evicted = [...serviceReleases.keys()].slice(
      0,
      Math.max(0, serviceReleases.size - MAX_CACHED_RELEASES),
    );
    if (!evicted.length) {
      return;
    }
    for (const key of evicted) {
      serviceReleases.delete(key);
    }
    db.transaction((tx) => {
      // Chunks stay below SQLite's bound-parameter limit.
      for (let start = 0; start < evicted.length; start += 500) {
        tx.delete(automationReleases)
          .where(inArray(automationReleases.id, evicted.slice(start, start + 500)))
          .run();
      }
    });
  }
  function serviceStoreRelease(release: FeedRelease) {
    const value = JSON.stringify(release);
    db.insert(automationReleases)
      .values({ id: `${release.sourceId}:${release.id}`, value })
      .onConflictDoUpdate({ set: { value }, target: automationReleases.id })
      .run();
  }
  const serviceSearch = Effect.fn("Discovery.search")(function* (
    query: string,
    sources: SourcePluginId[],
    cachedSearch = false,
  ) {
    const result: DiscoveryResult = { errors: [], releases: [] };
    yield* Effect.forEach(
      [...new Set(sources)],
      (sourceId) =>
        Effect.gen(function* () {
          const releases = yield* plugins.fetchSource(sourceId, query, cachedSearch);
          if (releases instanceof ElysiaStatus) {
            if (!plugins.plugin(sourceId).enabled || serviceLifecycle.closed) {
              return;
            }
            const message = releases.response.detail;
            result.errors.push({ message, sourceId });
            plugins.recordCheck(sourceId, message);
            return;
          }
          result.releases.push(...releases);
        }),
      { concurrency: "unbounded", discard: true },
    );
    if (serviceLifecycle.closed) {
      return { errors: [], releases: [] };
    }
    for (const release of result.releases) {
      const key = `${release.sourceId}:${release.id}`;
      // Re-inserting keeps the map ordered from least to most recently seen.
      serviceReleases.delete(key);
      serviceReleases.set(key, release);
      serviceStoreRelease(release);
    }
    servicePruneReleases();
    return result;
  });
  const serviceDiscover = Effect.fn("Discovery.discover")(function* (
    query: string,
    sources: SourcePluginId[] | undefined,
  ) {
    const known = plugins.sourceIds();
    if (sources?.some((id) => !known.includes(id))) {
      return problem(404, { detail: "Unknown plugin" });
    }
    const selected: SourcePluginId[] = sources ?? known;
    const active = [...new Set(selected)].filter((id) => plugins.plugin(id).enabled);
    const search = classicDiscovery(query);
    if (!(search.title && active.length) || serviceLifecycle.closed) {
      return { errors: [], releases: [], search };
    }
    const result = yield* serviceSearch(query, active);
    return {
      ...result,
      releases: result.releases
        .filter(
          (release) => release.sourceId !== "tsundere" || matchesClassicDiscovery(query, release),
        )
        .map((release) => publicRelease(release)),
      search,
    };
  });
  const serviceAddRelease = Effect.fn("Discovery.addRelease")(function* (
    sourceId: SourcePluginId,
    id: string,
    destinationId: string,
    paused: boolean,
    allowed?: () => boolean,
  ) {
    const release = serviceReleases.get(`${sourceId}:${id}`);
    if (!release) {
      return problem(404, { detail: "Search for this release before adding it" });
    }
    const key = release.infoHash ?? `${sourceId}:${id}`;
    const pending = serviceAdditions.get(key);
    if (pending) {
      return yield* pending;
    }
    const task = yield* Effect.cached(
      serviceDownloadRelease(release, destinationId, paused, allowed).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (serviceAdditions.get(key) === task) {
              serviceAdditions.delete(key);
            }
          }),
        ),
      ),
    );
    serviceAdditions.set(key, task);
    return yield* task;
  });
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
  const serviceDownloadRelease = Effect.fn("Discovery.downloadRelease")(function* (
    release: FeedRelease,
    destinationId: string,
    paused: boolean,
    allowed: (() => boolean) | undefined,
  ) {
    if (!plugins.plugin(release.sourceId).enabled || serviceLifecycle.closed) {
      return problem(409, { detail: "Plugin disabled" });
    }
    let input: string | Uint8Array = release.downloadUrl;
    if (!input.startsWith("magnet:")) {
      const file = yield* plugins.downloadFile(release);
      if (file instanceof ElysiaStatus) {
        return file;
      }
      input = file;
    }
    const parsedTorrent = yield* Effect.result(Effect.tryPromise(() => parseMetainfo(input)));
    if (Result.isFailure(parsedTorrent)) {
      return invalidMetainfo(parsedTorrent.failure);
    }
    const parsed = parsedTorrent.success;
    if (parsed.infoHash && release.infoHash !== parsed.infoHash) {
      release.infoHash = parsed.infoHash;
      serviceStoreRelease(release);
    }
    if (serviceLifecycle.closed || !plugins.plugin(release.sourceId).enabled) {
      return problem(409, { detail: "Plugin disabled" });
    }
    if (allowed && !allowed()) {
      return problem(409, { detail: "Automation changed or release ignored" });
    }
    const existing = engine
      .snapshot(null, false)
      .torrents.find((torrent) => torrent.id === parsed.infoHash);
    if (existing) {
      return { id: existing.id };
    }
    return yield* Effect.promise(() => engine.add(input, { destinationId, paused }));
  });
  const serviceClose = Effect.fn("Discovery.close")(function* () {
    if (serviceLifecycle.closed) {
      return;
    }
    serviceLifecycle.closed = true;
    serviceMappings.clear();
    yield* Effect.all([...serviceAdditions.values()].map(Effect.exit), {
      concurrency: "unbounded",
    });
  });
  for (const row of db
    .select()
    .from(automationReleases)
    .orderBy(sql`rowid`)
    .all()) {
    const release = decodeRelease(row.value);
    serviceReleases.set(`${release.sourceId}:${release.id}`, release);
  }
  servicePruneReleases();
  yield* Effect.addFinalizer(() => serviceClose());
  return {
    addRelease: serviceAddRelease,
    animeMapping: serviceAnimeMapping,
    cachedReleases: serviceCachedReleases,
    close: serviceClose,
    discover: serviceDiscover,
    search: serviceSearch,
  };
});

export const discoveryLayer = Layer.effect(Discovery, make);
