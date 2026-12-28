import { eq } from "drizzle-orm";
import { Clock, Context, Effect, Layer, Result, Schema, Semaphore } from "effect";
import { HttpClient } from "effect/http";
import { ElysiaStatus, problem } from "elysia";

import { automationPlugins, transmissionServers } from "../../../db/schema";
import { Database } from "../../lib/db";
import { providers } from "../../lib/providers";
import { normalizeTitle } from "../../lib/title";
import type { FeedRelease } from "../discovery/model";
import { TorrentClient } from "../torrents/service";
import { normalizePluginCredential, validatePluginCredential } from "./helpers/credentials";
import { parseNyaaHtml, parseRss, parseTsundere } from "./helpers/feeds";
import {
  downloadFromIndexer,
  inspectTorznab,
  paddedSeasons,
  readBounded,
  searchTorznab,
  splitSeries,
  torznabAccess,
  torznabQuery,
} from "./helpers/torznab";
import type {
  CredentialPluginId,
  PluginId,
  PluginState,
  RssSourceInput,
  SourcePluginId,
  StoredPlugin,
  TorznabSourceInput,
} from "./model";
import { isCredentialPlugin } from "./model";

export class Plugins extends Context.Service<Plugins, Effect.Success<typeof make>>()(
  "tofu/plugins",
) {}

const feedFailure = /^(?:Source unavailable|Invalid RSS feed|RSS feed missing|Invalid JSON feed)/u;
const decodeStoredPlugin = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      apiKey: Schema.optional(Schema.String),
      callsDay: Schema.optional(Schema.String),
      callsToday: Schema.optional(Schema.Number),
      capabilities: Schema.optional(
        Schema.Struct({
          limit: Schema.Number,
          search: Schema.Boolean,
          tvParameters: Schema.NullOr(Schema.Array(Schema.String).pipe(Schema.mutable)),
        }),
      ),
      checkedAt: Schema.optional(Schema.NullOr(Schema.Number)),
      dailyLimit: Schema.optional(Schema.Number),
      description: Schema.optional(Schema.String),
      enabled: Schema.optional(Schema.Boolean),
      error: Schema.optional(Schema.NullOr(Schema.String)),
      hasApiKey: Schema.optional(Schema.Boolean),
      id: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      removed: Schema.optional(Schema.Boolean),
      rssUrl: Schema.optional(Schema.String),
      torznabUrl: Schema.optional(Schema.String),
    }),
  ),
);
const defaults = {
  apiKey: "",
  callsDay: "",
  callsToday: 0,
  checkedAt: null,
  dailyLimit: 1000,
  enabled: false,
  error: null,
  hasApiKey: false,
};
const rssDescription = "Custom RSS feed. Searches filter the releases currently in this feed.";
const torznabDescription = "Custom Torznab indexer, searched directly.";
const maxCustomSources = 32;
export const plugins: Pick<PluginState, "id" | "name" | "description">[] = [
  {
    description: "Browse your anime library, sync watched episodes, and customize download rules.",
    id: "anilist",
    name: "AniList",
  },
  { description: "Search and follow releases through RSS.", id: "nyaa", name: "Nyaa" },
  {
    description: "Releases and metadata from the official JSON feed.",
    id: "tsundere",
    name: "Tsundere-Raws",
  },
  { description: "Torznab search with your personal key.", id: "c411", name: "C411" },
  {
    description: "Torznab search with a personal key that has the Torznab scope.",
    id: "v3x",
    name: "V3X",
  },
  {
    description: "Manage torrents running on a transmission-daemon through its RPC interface.",
    id: "transmission",
    name: "Transmission",
  },
];

function configureC411Search(url: URL, query: string) {
  const series = splitSeries(query);
  url.searchParams.set("t", series ? "tvsearch" : "search");
  url.searchParams.set("q", series ? series.title : query);
  if (series) {
    url.searchParams.set("season", String(series.season));
    if (series.episode !== null) {
      url.searchParams.set("ep", String(series.episode));
    }
  }
}

const make = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const torrents = yield* TorrentClient;
  const http = HttpClient.withScope(client);
  const db = yield* Database;

  const servicePlugins = new Map<PluginId, StoredPlugin>();
  const serviceListeners = new Set<() => void>();
  const serviceLifecycle: { closed: boolean } = { closed: false };
  const serviceRequests = new Map<PluginId, Set<AbortController>>();
  const serviceC411Queue = yield* Semaphore.make(1);
  let serviceC411NextAt = 0;
  const servicePauses = new Map<string, number>();
  const serviceSearches = new Map<
    string,
    { expires: number; operation: ReturnType<typeof serviceFetchUncached> }
  >();
  const serviceTsundereQueue = yield* Semaphore.make(1);
  let serviceTsundereCache: { expires: number; releases: FeedRelease[] } | null = null;
  function serviceSubscribeChanges(listener: () => void) {
    serviceListeners.add(listener);
    return () => {
      serviceListeners.delete(listener);
    };
  }
  function serviceSnapshot() {
    const sources = new Set(serviceSourceIds());
    return Array.from(servicePlugins.values())
      .filter((plugin) => !plugin.removed)
      .map(({ apiKey, callsDay, capabilities, rssUrl, removed, torznabUrl, ...plugin }) => ({
        ...plugin,
        callsToday:
          callsDay === new Date(Date.now()).toISOString().slice(0, 10) ? plugin.callsToday : 0,
        hasApiKey: Boolean(apiKey),
        source: sources.has(plugin.id),
      }));
  }
  function serviceRssSources() {
    return Array.from(servicePlugins.values()).flatMap((plugin) =>
      plugin.rssUrl && !plugin.removed
        ? [{ enabled: plugin.enabled, id: plugin.id, name: plugin.name, url: plugin.rssUrl }]
        : [],
    );
  }
  function serviceTorznabSources() {
    return Array.from(servicePlugins.values()).flatMap((plugin) =>
      plugin.torznabUrl && !plugin.removed
        ? [
            {
              enabled: plugin.enabled,
              error: plugin.error,
              hasApiKey: Boolean(plugin.apiKey),
              id: plugin.id,
              name: plugin.name,
              url: plugin.torznabUrl,
            },
          ]
        : [],
    );
  }
  function serviceCustomSourcesFull() {
    return serviceRssSources().length + serviceTorznabSources().length >= maxCustomSources;
  }
  function servicePause(id: string) {
    return (milliseconds: number) => {
      servicePauses.set(id, Date.now() + milliseconds);
    };
  }
  const serviceSaveTorznab = Effect.fn("Plugins.saveTorznab")(function* (
    id: string | null,
    input: TorznabSourceInput,
  ) {
    const current = id === null ? undefined : servicePlugins.get(id);
    if (id !== null && (!current?.torznabUrl || current.removed)) {
      return problem(404, { detail: "Unknown Torznab indexer" });
    }
    if (!current && serviceCustomSourcesFull()) {
      return problem(409, { detail: "At most 32 custom sources are allowed" });
    }
    const access = torznabAccess(input, current);
    if (access instanceof ElysiaStatus) {
      return access;
    }
    const { apiKey, url } = access;
    const sourceId = id ?? `torznab.${crypto.randomUUID()}`;
    const known =
      access.known ??
      (yield* inspectTorznab({ apiKey, id: sourceId, url }, servicePause(sourceId)).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      ));
    if (known instanceof ElysiaStatus) {
      return known;
    }
    if (serviceLifecycle.closed || (id !== null && servicePlugins.get(id) !== current)) {
      return problem(409, { detail: "This indexer changed. Try again." });
    }
    const plugin: StoredPlugin = {
      ...defaults,
      description: torznabDescription,
      ...current,
      apiKey,
      capabilities: known.capabilities,
      enabled: input.enabled,
      error: null,
      id: sourceId,
      name: input.name,
      torznabUrl: known.url,
    };
    serviceAbort(plugin.id);
    serviceForgetSearches(plugin.id);
    servicePlugins.set(plugin.id, plugin);
    serviceStorePlugin(plugin);
    return serviceTorznabSources();
  });
  function serviceRemoveTorznab(id: string) {
    const plugin = servicePlugins.get(id);
    if (!plugin?.torznabUrl || plugin.removed) {
      return problem(404, { detail: "Unknown Torznab indexer" });
    }
    serviceAbort(id);
    serviceForgetSearches(id);
    const removed = { ...plugin, apiKey: "", enabled: false, removed: true, torznabUrl: "" };
    servicePlugins.set(id, removed);
    serviceStorePlugin(removed);
    return serviceTorznabSources();
  }
  function serviceSaveRss(id: string | null, input: RssSourceInput) {
    const current = id === null ? null : servicePlugins.get(id);
    if (id !== null && (!current?.rssUrl || current.removed)) {
      return problem(404, { detail: "Unknown RSS source" });
    }
    if (!current && serviceCustomSourcesFull()) {
      return problem(409, { detail: "At most 32 custom sources are allowed" });
    }
    const plugin: StoredPlugin = {
      ...defaults,
      description: rssDescription,
      id: id ?? `rss.${crypto.randomUUID()}`,
      ...current,
      enabled: input.enabled,
      error: null,
      name: input.name,
      rssUrl: input.url,
    };
    serviceAbort(plugin.id);
    serviceForgetSearches(plugin.id);
    servicePlugins.set(plugin.id, plugin);
    serviceStorePlugin(plugin);
    return serviceRssSources();
  }
  function serviceRemoveRss(id: string) {
    const plugin = servicePlugins.get(id);
    if (!plugin?.rssUrl || plugin.removed) {
      return problem(404, { detail: "Unknown RSS source" });
    }
    serviceAbort(id);
    serviceForgetSearches(id);
    // Disabled tombstones keep existing rules and release history safe after source removal.
    const removed = { ...plugin, enabled: false, removed: true, rssUrl: "" };
    servicePlugins.set(id, removed);
    serviceStorePlugin(removed);
    return serviceRssSources();
  }
  function serviceForgetSearches(id: string) {
    for (const key of serviceSearches.keys()) {
      if (key.startsWith(`${id}:`)) {
        serviceSearches.delete(key);
      }
    }
  }
  function serviceSourceIds() {
    return [
      "nyaa",
      "tsundere",
      "c411",
      "v3x",
      ...serviceRssSources().map((source) => source.id),
      ...serviceTorznabSources().map((source) => source.id),
    ];
  }
  function serviceRecordCheck(id: PluginId, error: string | null) {
    const plugin = servicePlugins.get(id);
    if (plugin && !serviceLifecycle.closed) {
      plugin.error = error;
      plugin.checkedAt = Date.now();
      serviceStorePlugin(plugin);
    }
  }
  function serviceStorePlugin(plugin: StoredPlugin) {
    const value = JSON.stringify(plugin);
    db.insert(automationPlugins)
      .values({ id: plugin.id, value })
      .onConflictDoUpdate({ set: { value }, target: automationPlugins.id })
      .run();
  }
  function servicePlugin(id: string) {
    const plugin = servicePlugins.get(id as PluginId);
    if (!plugin) {
      throw new Error(`Unknown plugin ${id}`);
    }
    return structuredClone(plugin);
  }
  function serviceConfigure(
    id: string,
    input: { enabled: boolean; apiKey?: string; dailyLimit?: number },
  ) {
    const stored = servicePlugins.get(id as PluginId);
    if (!stored || stored.removed) {
      return problem(404, { detail: "Unknown plugin" });
    }
    const plugin = structuredClone(stored);
    const next = {
      ...plugin,
      ...input,
      apiKey: input.apiKey === undefined ? plugin.apiKey : input.apiKey.trim(),
      error: null,
    };
    if (next.enabled && isCredentialPlugin(id) && !next.apiKey) {
      return problem(400, { detail: "Add your API key before enabling this plugin" });
    }
    if (id === "tsundere") {
      serviceTsundereCache = null;
      serviceAbort("tsundere");
    }
    serviceForgetSearches(id);
    servicePlugins.set(next.id, next);
    if (!next.enabled) {
      serviceAbort(next.id);
    }
    serviceStorePlugin(next);
    for (const listener of serviceListeners) {
      listener();
    }
    return serviceSnapshot();
  }
  const serviceTest = Effect.fn("Plugins.test")(function* (id: string) {
    if (!serviceSourceIds().includes(id)) {
      return problem(404, { detail: "Unknown plugin" });
    }
    serviceForgetSearches(id);
    if (id === "tsundere") {
      serviceTsundereCache = null;
    }
    const plugin = servicePlugins.get(id);
    if (plugin?.torznabUrl) {
      const { apiKey, torznabUrl: url } = plugin;
      const inspected = yield* inspectTorznab({ apiKey, id, url }, servicePause(id)).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      if (inspected instanceof ElysiaStatus) {
        return inspected;
      }
      servicePauses.delete(id);
      plugin.capabilities = inspected.capabilities;
      serviceRecordCheck(id, null);
      return serviceSnapshot();
    }
    const releases = yield* serviceFetchUncached(id, "");
    if (releases instanceof ElysiaStatus) {
      return releases;
    }
    return serviceSnapshot();
  });
  const serviceConnect = Effect.fn("Plugins.connect")(function* (
    id: string,
    input: { apiKey?: string; enabled: boolean; dailyLimit?: number },
  ) {
    if (!isCredentialPlugin(id)) {
      return problem(400, { detail: "This plugin does not use an API key" });
    }
    const plugin = servicePlugins.get(id);
    if (!plugin || serviceLifecycle.closed) {
      return problem(409, { detail: "Plugin unavailable" });
    }
    const apiKey = yield* serviceValidateCredential(id, input.apiKey ?? "", plugin);
    if (apiKey instanceof ElysiaStatus) {
      return apiKey;
    }
    const configured = serviceConfigure(id, { ...input, apiKey });
    if (configured instanceof ElysiaStatus) {
      return configured;
    }
    const updated = servicePlugins.get(id);
    if (updated) {
      updated.checkedAt = Date.now();
      serviceStorePlugin(updated);
    }
    return serviceSnapshot();
  });
  const serviceRequest = Effect.fn("Plugins.request")(function* <Result>(
    id: PluginId,
    timeoutMs: number,
    reserve: Effect.Effect<void> | null,
    run: (controller: AbortController) => Effect.Effect<Result>,
  ) {
    if (serviceLifecycle.closed) {
      return problem(409, { detail: "Plugin unavailable" });
    }
    const controller = new AbortController();
    const active = serviceRequests.get(id) ?? new Set<AbortController>();
    active.add(controller);
    serviceRequests.set(id, active);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        controller.abort();
        active.delete(controller);
      }),
    );
    if (controller.signal.aborted) {
      return problem(409, { detail: "Plugin request cancelled" });
    }
    const result = yield* Effect.raceFirst(
      Effect.gen(function* () {
        if (reserve) {
          yield* reserve;
        }
        return yield* run(controller).pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () =>
              Effect.sync(() => {
                controller.abort();
                return problem(409, { detail: "Plugin request cancelled" });
              }),
          }),
        );
      }),
      Effect.callback<
        ReturnType<typeof problem<409, { readonly detail: "Plugin request cancelled" }>>
      >((resume) => {
        const abort = () =>
          resume(Effect.succeed(problem(409, { detail: "Plugin request cancelled" })));
        controller.signal.addEventListener("abort", abort, { once: true });
        if (controller.signal.aborted) {
          abort();
        }
        return Effect.sync(() => controller.signal.removeEventListener("abort", abort));
      }),
    );
    if (controller.signal.aborted && !(result instanceof ElysiaStatus)) {
      return problem(409, { detail: "Plugin request cancelled" });
    }
    return result;
  }, Effect.scoped);
  const serviceReserveC411 = Effect.fn("Plugins.reserveC411")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (serviceC411NextAt > now) {
      yield* Effect.sleep(serviceC411NextAt - now);
    }
    serviceC411NextAt = (yield* Clock.currentTimeMillis) + 4100;
  }, serviceC411Queue.withPermits(1));
  const serviceTsundereCatalog = Effect.fn("Plugins.tsundereCatalog")(function* () {
    const plugin = servicePlugins.get("tsundere");
    if (!plugin?.enabled || serviceLifecycle.closed) {
      return [];
    }
    if (serviceTsundereCache && serviceTsundereCache.expires > Date.now()) {
      return structuredClone(serviceTsundereCache.releases);
    }
    return yield* serviceRequest("tsundere", 30_000, null, () =>
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keep bounded partition traversal and completeness validation together.
      Effect.gen(function* () {
        const pending: { filters: [string, string][]; dimensions: ("quality" | "codec")[] }[] = [
          { dimensions: ["quality", "codec"], filters: [] },
        ];
        const releases = new Map<string, FeedRelease>();
        const identities = new Set<string>();
        let total = 0;
        let requests = 0;
        for (const partition of pending) {
          requests += 1;
          if (requests > 32) {
            return problem(502, { detail: "Tsundere catalogue exceeds public filter coverage" });
          }
          const url = new URL(providers.tsundere);
          url.searchParams.set("limit", "250");
          url.searchParams.set("provider", "nyaa.si");
          for (const [name, value] of partition.filters) {
            url.searchParams.set(name, value);
          }
          const fetched = yield* Effect.result(
            Effect.gen(function* () {
              const response = yield* http.get(url);
              if (response.status < 200 || response.status >= 300) {
                return problem(502, { detail: `Source unavailable (HTTP ${response.status})` });
              }
              return yield* parseTsundere(yield* response.text);
            }),
          );
          if (Result.isFailure(fetched)) {
            const cause = fetched.failure;
            return problem(502, {
              detail:
                cause instanceof Error && feedFailure.test(cause.message)
                  ? cause.message
                  : "Unable to read the Tsundere catalogue",
            });
          }
          const page = fetched.success;
          if (page instanceof ElysiaStatus) {
            return page;
          }
          if (requests === 1) {
            ({ total } = page);
          }
          if (new Set(page.identities).size < page.total) {
            const [dimension] = partition.dimensions;
            if (!dimension || page.options[dimension].length === 0) {
              return problem(502, { detail: "Incomplete Tsundere catalogue" });
            }
            for (const value of new Set(page.options[dimension])) {
              pending.push({
                dimensions: partition.dimensions.slice(1),
                filters: [...partition.filters, [dimension, value]],
              });
            }
          }
          for (const identity of page.identities) {
            identities.add(identity);
          }
          for (const release of page.releases) {
            releases.set(release.id, release);
          }
        }
        if (identities.size < total) {
          return problem(502, { detail: "Incomplete Tsundere catalogue" });
        }
        if (servicePlugins.get("tsundere") !== plugin || serviceLifecycle.closed) {
          return problem(409, { detail: "Plugin request cancelled" });
        }
        const result = Array.from(releases.values());
        serviceTsundereCache = { expires: Date.now() + 300_000, releases: result };
        serviceRecordCheck("tsundere", null);
        return structuredClone(result);
      }).pipe(Effect.scoped),
    );
  }, serviceTsundereQueue.withPermits(1));
  const serviceRssCatalog = Effect.fn("Plugins.rssCatalog")(function* (
    sourceId: SourcePluginId,
    query: string,
    plugin: StoredPlugin,
  ) {
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    if (plugin.callsDay !== day) {
      plugin.callsDay = day;
      plugin.callsToday = 0;
    }
    if (plugin.callsToday >= plugin.dailyLimit) {
      return problem(429, { detail: "The RSS source's daily request limit was reached" });
    }
    plugin.callsToday += 1;
    serviceStorePlugin(plugin);
    return yield* serviceRequest(sourceId, 12_000, null, () =>
      Effect.gen(function* () {
        const fetched = yield* Effect.result(
          Effect.gen(function* () {
            const response = yield* http.get(plugin.rssUrl ?? "");
            if (response.status < 200 || response.status >= 300) {
              return problem(502, { detail: `Source unavailable (HTTP ${response.status})` });
            }
            const body = yield* readBounded(response);
            return yield* parseRss(body.toString("utf8"), sourceId);
          }),
        );
        if (Result.isFailure(fetched)) {
          return problem(502, {
            detail: "Unable to read the RSS feed. Check its URL and format.",
          });
        }
        const releases = fetched.success;
        if (releases instanceof ElysiaStatus) {
          return releases;
        }
        if (servicePlugins.get(sourceId) !== plugin || !plugin.enabled || serviceLifecycle.closed) {
          return [];
        }
        const terms = normalizeTitle(query).split(" ").filter(Boolean);
        serviceRecordCheck(sourceId, null);
        return releases
          .filter((release) => {
            const title = normalizeTitle(release.title);
            return terms.every((term) => title.includes(term));
          })
          .map((release) => ({
            ...release,
            id: Bun.SHA256.hash(release.id, "hex"),
            privateDownload: true,
          }));
      }).pipe(Effect.scoped),
    );
  });
  const serviceTorznabSearch = Effect.fn("Plugins.torznabSearch")(function* (
    sourceId: SourcePluginId,
    query: string,
    plugin: StoredPlugin,
  ) {
    const { apiKey, capabilities, torznabUrl: url } = plugin;
    if (!(url && capabilities)) {
      return problem(409, { detail: "Plugin unavailable" });
    }
    if ((servicePauses.get(sourceId) ?? 0) > Date.now()) {
      return problem(429, {
        detail: "The indexer's request limit was reached. Tofu tries again later.",
      });
    }
    return yield* serviceRequest(sourceId, 45_000, null, () =>
      Effect.gen(function* () {
        const releases = yield* searchTorznab(
          { apiKey, id: sourceId, url },
          torznabQuery(query, capabilities),
          servicePause(sourceId),
        ).pipe(Effect.provideService(HttpClient.HttpClient, client));
        if (releases instanceof ElysiaStatus) {
          return releases;
        }
        if (servicePlugins.get(sourceId) !== plugin || !plugin.enabled || serviceLifecycle.closed) {
          return [];
        }
        serviceRecordCheck(sourceId, null);
        return releases;
      }),
    );
  });
  const serviceFetchUncached = Effect.fn("Plugins.fetchUncached")(function* (
    sourceId: SourcePluginId,
    query: string,
  ) {
    const plugin = servicePlugins.get(sourceId);
    if (!plugin?.enabled) {
      return [];
    }
    if (plugin.rssUrl) {
      return yield* serviceRssCatalog(sourceId, query, plugin);
    }
    if (plugin.torznabUrl) {
      return yield* serviceTorznabSearch(sourceId, query, plugin);
    }
    if (sourceId !== "nyaa" && sourceId !== "tsundere" && !isCredentialPlugin(sourceId)) {
      return problem(409, { detail: "Plugin unavailable" });
    }
    if (sourceId === "tsundere") {
      return yield* serviceTsundereCatalog();
    }
    const url = new URL(providers[sourceId]);
    if (sourceId === "nyaa") {
      url.searchParams.set("page", "rss");
      url.searchParams.set("q", query);
    }
    if (isCredentialPlugin(sourceId)) {
      if (sourceId === "c411") {
        configureC411Search(url, query);
      } else {
        url.searchParams.set("t", "search");
        url.searchParams.set("q", paddedSeasons(query));
      }
      url.searchParams.set("apikey", plugin.apiKey);
      url.searchParams.set("limit", "100");
    }
    return yield* serviceRequest(
      sourceId,
      12_000,
      sourceId === "c411" ? serviceReserveC411() : null,
      () =>
        Effect.gen(function* () {
          const fetched = yield* Effect.result(
            Effect.gen(function* () {
              const response = yield* http.get(url);
              const ok = response.status >= 200 && response.status < 300;
              if (sourceId === "nyaa" && !ok) {
                url.searchParams.delete("page");
                const fallback = yield* http.get(url);
                if (fallback.status < 200 || fallback.status >= 300) {
                  return problem(502, { detail: `Source unavailable (HTTP ${fallback.status})` });
                }
                return parseNyaaHtml(yield* fallback.text, url.href);
              }
              if (!ok) {
                return problem(502, { detail: `Source unavailable (HTTP ${response.status})` });
              }
              return yield* parseRss(yield* response.text, sourceId);
            }),
          );
          if (Result.isFailure(fetched)) {
            const cause = fetched.failure;
            return problem(502, {
              detail:
                cause instanceof Error && feedFailure.test(cause.message)
                  ? cause.message
                  : "Unable to connect to the source",
            });
          }
          const releases = fetched.success;
          if (releases instanceof ElysiaStatus) {
            return releases;
          }
          if (
            servicePlugins.get(sourceId) !== plugin ||
            !plugin.enabled ||
            serviceLifecycle.closed
          ) {
            return [];
          }
          serviceRecordCheck(sourceId, null);
          return releases;
        }).pipe(Effect.scoped),
    );
  });
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keep cache reservation, lifecycle checks and failure eviction together.
  const serviceFetchSource = Effect.fn("Plugins.fetchSource")(function* (
    sourceId: SourcePluginId,
    query: string,
    cachedSearch = false,
  ) {
    if (!servicePlugins.get(sourceId)?.enabled || serviceLifecycle.closed) {
      return [];
    }
    if (!cachedSearch || sourceId === "tsundere") {
      return yield* serviceFetchUncached(sourceId, query);
    }
    const key = `${sourceId}:${query}`;
    const cached = serviceSearches.get(key);
    if (cached && cached.expires > Date.now()) {
      const result = yield* cached.operation;
      return result instanceof ElysiaStatus ? result : structuredClone(result);
    }
    const operation = yield* Effect.cached(serviceFetchUncached(sourceId, query));
    if (serviceSearches.size >= 100) {
      const [oldest] = serviceSearches.keys();
      if (oldest) {
        serviceSearches.delete(oldest);
      }
    }
    const reservation = { expires: Number.POSITIVE_INFINITY, operation };
    serviceSearches.set(key, reservation);
    const result = yield* operation.pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          if (serviceSearches.get(key) === reservation) {
            serviceSearches.delete(key);
          }
        }),
      ),
    );
    if (serviceSearches.get(key) === reservation) {
      if (result instanceof ElysiaStatus) {
        serviceSearches.delete(key);
      } else {
        reservation.expires = Date.now() + 60_000;
      }
    }
    return result instanceof ElysiaStatus ? result : structuredClone(result);
  });
  const serviceValidateCredential = Effect.fn("Plugins.validateCredential")(function* (
    id: CredentialPluginId,
    input: string,
    plugin: StoredPlugin,
  ) {
    const apiKey = normalizePluginCredential(id, input);
    if (apiKey instanceof ElysiaStatus) {
      return apiKey;
    }
    if (!apiKey) {
      return problem(400, { detail: "Paste your API key before validating the connection" });
    }
    const reserve = id === "c411" ? serviceReserveC411() : null;
    const validated = yield* serviceRequest(id, 15_000, reserve, (controller) =>
      Effect.gen(function* () {
        const rejected = yield* validatePluginCredential({
          apiKey,
          endpoint: providers[id],
          id,
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));
        if (rejected) {
          return rejected;
        }
        if (
          serviceLifecycle.closed ||
          controller.signal.aborted ||
          servicePlugins.get(id) !== plugin
        ) {
          return problem(409, {
            detail: "Plugin settings changed. Try validating the key again.",
          });
        }
        return null;
      }).pipe(Effect.scoped),
    );
    return validated ?? apiKey;
  });
  const serviceDownloadTorrent = Effect.fn("Plugins.downloadTorrent")(function* (url: string) {
    let completed = false;
    const downloaded = yield* Effect.result(
      Effect.acquireUseRelease(
        Effect.sync(() => crypto.randomUUID()),
        (id) =>
          Effect.tryPromise(() => torrents.fetchTorrentFile(url, id)).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                completed = true;
              }),
            ),
          ),
        (id) => (completed ? Effect.void : Effect.sync(() => torrents.cancelTorrentFetch(id))),
      ),
    );
    if (Result.isFailure(downloaded)) {
      return problem(502, { detail: "Unable to download the torrent file" });
    }
    return downloaded.success;
  });
  const serviceDownloadFile = Effect.fn("Plugins.downloadFile")(function* (release: FeedRelease) {
    const indexerUrl = servicePlugins.get(release.sourceId)?.torznabUrl;
    if (indexerUrl) {
      return yield* serviceRequest(release.sourceId, 45_000, null, () =>
        Effect.gen(function* () {
          const downloaded = yield* Effect.result(
            downloadFromIndexer(release.downloadUrl, indexerUrl).pipe(
              Effect.provideService(HttpClient.HttpClient, client),
            ),
          );
          if (Result.isFailure(downloaded)) {
            return problem(502, { detail: "Unable to download the torrent file" });
          }
          const file = downloaded.success;
          return typeof file === "string" && !file.startsWith("magnet:")
            ? yield* serviceDownloadTorrent(file)
            : file;
        }),
      );
    }
    return yield* serviceRequest(release.sourceId, 15_000, null, () =>
      serviceDownloadTorrent(release.downloadUrl),
    );
  });
  function serviceAbort(id: PluginId) {
    for (const controller of serviceRequests.get(id) ?? []) {
      controller.abort();
    }
  }
  function serviceClose() {
    serviceLifecycle.closed = true;
    serviceSearches.clear();
    serviceTsundereCache = null;
    for (const id of serviceRequests.keys()) {
      serviceAbort(id);
    }
  }
  const transmissionAlreadyConfigured = db.select().from(transmissionServers).get() !== undefined;
  for (const plugin of plugins) {
    const row = db
      .select()
      .from(automationPlugins)
      .where(eq(automationPlugins.id, plugin.id))
      .get();
    servicePlugins.set(plugin.id, {
      ...plugin,
      ...defaults,
      enabled: plugin.id === "transmission" && transmissionAlreadyConfigured,
      ...(row ? decodeStoredPlugin(row.value) : {}),
    });
  }
  for (const row of db.select().from(automationPlugins).all()) {
    const torznab = row.id.startsWith("torznab.");
    if (!(torznab || row.id.startsWith("rss."))) {
      continue;
    }
    const stored = decodeStoredPlugin(row.value);
    if ((torznab ? stored.torznabUrl : stored.rssUrl) === undefined) {
      continue;
    }
    servicePlugins.set(row.id, {
      ...defaults,
      description: torznab ? torznabDescription : rssDescription,
      name: torznab ? "Torznab indexer" : "RSS source",
      ...stored,
      id: row.id,
    });
  }
  yield* Effect.addFinalizer(() => Effect.sync(serviceClose));
  return {
    configure: serviceConfigure,
    connect: serviceConnect,
    downloadFile: serviceDownloadFile,
    fetchSource: serviceFetchSource,
    plugin: servicePlugin,
    recordCheck: serviceRecordCheck,
    removeRss: serviceRemoveRss,
    removeTorznab: serviceRemoveTorznab,
    rssSources: serviceRssSources,
    saveRss: serviceSaveRss,
    saveTorznab: serviceSaveTorznab,
    snapshot: serviceSnapshot,
    sourceIds: serviceSourceIds,
    subscribeChanges: serviceSubscribeChanges,
    test: serviceTest,
    torznabSources: serviceTorznabSources,
  };
});

export const pluginsLayer = Layer.effect(Plugins, make);
