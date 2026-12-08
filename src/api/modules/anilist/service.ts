import { isAbsolute, join, resolve } from "node:path";

import { eq } from "drizzle-orm";
import { Cause, Context, Effect, Fiber, Layer, Result, Schedule, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ElysiaStatus, problem } from "elysia";
import { createLogger } from "evlog";

import { anilistState } from "../../../db/schema";
import type { DatabaseConnection } from "../../lib/db";
import { Database } from "../../lib/db";
import { instance } from "../../lib/instance";
import { refreshRecords } from "../../lib/persisted-cache";
import { providers } from "../../lib/providers";
import type { AutomationDraft } from "../automation/model";
import { Automation } from "../automation/service";
import { ReleaseAutomation } from "../automation/services/release-automation";
import { Plugins } from "../plugins/service";
import { TorrentClient } from "../torrents/service";
import type { LibraryQuery } from "./graphql/generated";
import type { AniListCancelled, AniListRequest, AniListUnavailable } from "./graphql/transport";
import { anilistRequestError, createAniListSdk } from "./graphql/transport";
import { catalogMedia } from "./helpers/catalog";
import { readAniListClient } from "./helpers/client";
import { editorState, isAniListStatus, validateEntryUpdate } from "./helpers/editor";
import { AniListAuthorization } from "./helpers/oauth";
import {
  decodeAniListAccount,
  decodeAniListCache,
  decodeAniListConfig,
  decodeAniListRule,
  decodeAniListSelection,
  decodeAniListStatuses,
  decodeAniListSubscription,
  decodeAniListWatched,
} from "./helpers/persistence";
import type {
  AniListEntry,
  AniListMedia,
  AniListState,
  AniListStatus,
  AniListSubscription,
} from "./helpers/types";
import type { AniListListUpdate, AniListThreadProposal } from "./model";

/** The AniList account, list, editor, OAuth and tracking subscriptions. */
export class AniList extends Context.Service<AniList, Effect.Success<typeof make>>()(
  "tofu/anilist",
) {}

interface AniListConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  userName: string;
}
interface AniListCache {
  account: ReturnType<typeof decodeAniListAccount>;
  entries: AniListEntry[];
  key: string;
  updatedAt: number;
}

const folderMarks = /\p{M}/gu;
const folderSeparators = /[^a-z0-9]+/gu;
const folderEdges = /^-+|-+$/gu;
function animeFolder(entry: AniListEntry) {
  return (
    entry.title
      .normalize("NFKD")
      .replace(folderMarks, "")
      .toLowerCase()
      .replace(folderSeparators, "-")
      .replace(folderEdges, "") || `anime-${entry.mediaId}`
  );
}

function collectEntries(
  collection: NonNullable<LibraryQuery["MediaListCollection"]>,
  found: Map<number, AniListEntry>,
) {
  for (const group of collection.lists ?? []) {
    for (const entry of group?.entries ?? []) {
      if (!(entry?.media && isAniListStatus(entry.status))) {
        continue;
      }
      if (entry.progress === null) {
        continue;
      }
      const media = catalogMedia(entry.media);
      const aliases = media.aliases.slice(0, 30);
      const [title] = aliases;
      if (!title) {
        continue;
      }
      found.set(media.mediaId, {
        ...media,
        aliases,
        automationId: null,
        completedEpisodes: [],
        genres: media.genres.slice(0, 30),
        progress: Math.max(0, entry.progress),
        status: entry.status,
        title,
      });
    }
  }
}

const make = Effect.gen(function* () {
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const decodeToken = HttpClientResponse.schemaBodyJson(
    Schema.Struct({ access_token: Schema.NonEmptyString }),
  );
  const db = yield* Database;
  const automation = yield* Automation;
  const engine = yield* TorrentClient;
  const plugins = yield* Plugins;
  const releaseAutomation = yield* ReleaseAutomation;
  const client = yield* Effect.tryPromise(() =>
    readAniListClient(instance.profile, process.env.TOFU_ANILIST_CLIENT_ID, process.execPath),
  );
  const scope = yield* Effect.scope;

  let serviceConfig: AniListConfig = {
    clientId: "9037",
    clientSecret: "",
    redirectUri: "tofu://oauth/anilist",
    userName: "",
  };
  let serviceVisibleStatuses: AniListStatus[] = ["CURRENT", "PLANNING"];
  let serviceEntries: AniListEntry[] = [];
  let serviceConnectedUser: string | null = null;
  let serviceAccount: ReturnType<typeof decodeAniListAccount> | null = null;
  let serviceCache: AniListCache | null = null;
  let serviceListFlight: {
    key: string;
    operation: Effect.Effect<
      AniListState | Exclude<Effect.Success<ReturnType<typeof serviceLoadList>>, null>
    >;
  } | null = null;
  let serviceRefreshError: string | null = null;
  let serviceRetryAt = 0;
  const serviceSelections = new Map<string, boolean>();
  const serviceWatched = new Map<string, number[]>();
  const serviceAnimeRules = new Map<string, string>();
  const serviceEpisodeRuns = new Map<number, Promise<void>>();
  let serviceListRevision = 0;
  const serviceSubscriptions = new Map<string, AniListSubscription>();
  const serviceRuns = new Map<string, ReturnType<typeof serviceReconcile>>();
  const serviceDestinationRuns = new Map<string, ReturnType<typeof engine.saveDestination>>();
  const serviceRequests = new Set<AbortController>();
  const serviceLifecycle: { closed: boolean; started: boolean } = {
    closed: false,
    started: false,
  };
  let serviceTimer: Fiber.Fiber<void> | null = null;
  let serviceCallbackServer: ReturnType<typeof Bun.serve> | null = null;
  let serviceCallbackTimeout: ReturnType<typeof setTimeout> | null = null;
  let serviceOauthState: string | null = null;
  let serviceAuthorization: AniListAuthorization;
  const serviceSdk = createAniListSdk(providers.aniList, () => plugins.plugin("anilist").apiKey);

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
  function serviceRestore() {
    for (const row of db.select().from(anilistState).all()) {
      if (row.id === "preferences") {
        serviceVisibleStatuses = decodeAniListStatuses(row.value);
      } else if (row.id === "config") {
        serviceConfig = { ...serviceConfig, ...decodeAniListConfig(row.value) };
        serviceConfig.clientId ||= "9037";
      } else if (row.id === "profile") {
        serviceAccount = decodeAniListAccount(row.value);
      } else if (row.id === "list-cache") {
        const cached = decodeAniListCache(row.value);
        serviceCache = Result.isSuccess(cached) ? cached.success : null;
      } else if (row.id.startsWith("anime-rule:")) {
        serviceAnimeRules.set(row.id, decodeAniListRule(row.value));
      } else if (row.id.startsWith("watched:")) {
        serviceWatched.set(row.id, decodeAniListWatched(row.value));
      } else if (row.id.startsWith("selection:")) {
        serviceSelections.set(row.id, decodeAniListSelection(row.value));
      } else {
        const subscription = decodeAniListSubscription(row.value);
        serviceSubscriptions.set(subscription.id, subscription);
      }
    }
  }
  function serviceWriteState(id: string, value: string, connection?: DatabaseConnection) {
    const currentDb = connection ?? db;
    currentDb
      .insert(anilistState)
      .values({ id, value })
      .onConflictDoUpdate({ set: { value }, target: anilistState.id })
      .run();
  }
  function serviceCacheKey() {
    const token = plugins.plugin("anilist").apiKey;
    return Bun.SHA256.hash(
      JSON.stringify([
        providers.aniList,
        token ? ["token", token] : ["public", serviceConfig.userName.trim().toLowerCase()],
      ]),
      "hex",
    );
  }
  function serviceCheckCacheIdentity() {
    if (serviceCache && serviceCache.key !== serviceCacheKey()) {
      serviceCache = null;
      serviceEntries = [];
      serviceAccount = null;
      serviceConnectedUser = null;
      serviceRefreshError = null;
      serviceRetryAt = 0;
      db.delete(anilistState).where(eq(anilistState.id, "list-cache")).run();
    }
  }
  function serviceSnapshot(): AniListState {
    serviceCheckCacheIdentity();
    const { clientSecret, ...config } = serviceConfig;
    return {
      ...config,
      accountId: serviceAccount?.id ?? null,
      authenticated: Boolean(plugins.plugin("anilist").apiKey),
      authorizationError: serviceAuthorization.error,
      authorizationPending: serviceAuthorization.pending || serviceOauthState !== null,
      avatarImage: serviceAccount?.avatar?.large ?? null,
      connectedUser: serviceConnectedUser,
      entries: serviceEntries.map((entry) => ({
        ...entry,
        automationId: serviceAnimeRule(entry.mediaId)?.id ?? null,
        completedEpisodes: serviceCompletedEpisodes(entry),
      })),
      hasClientSecret: Boolean(clientSecret),
      lastSyncedAt: serviceCache?.updatedAt ?? null,
      refreshError: serviceRefreshError,
      refreshing: serviceListFlight?.key === serviceCacheKey(),
      selections: serviceEntries.map((entry) => ({
        enabled: serviceAccepted(entry.mediaId),
        mediaId: entry.mediaId,
      })),
      subscriptions: [...serviceSubscriptions.values()],
      visibleStatuses: serviceVisibleStatuses,
    };
  }
  function serviceWritePreferences(tx: DatabaseConnection, visibleStatuses: AniListStatus[]) {
    serviceWriteState("preferences", JSON.stringify(visibleStatuses), tx);
    return { visibleStatuses };
  }
  function serviceRefreshState() {
    const rows = db.select().from(anilistState).all();
    const preferences = rows.find(({ id }) => id === "preferences");
    serviceVisibleStatuses = preferences
      ? decodeAniListStatuses(preferences.value)
      : ["CURRENT", "PLANNING"];
    refreshRecords(
      serviceSelections,
      rows.filter(({ id }) => id.startsWith("selection:")),
      decodeAniListSelection,
    );
    refreshRecords(
      serviceAnimeRules,
      rows.filter(({ id }) => id.startsWith("anime-rule:")),
      decodeAniListRule,
    );
    refreshRecords(
      serviceSubscriptions,
      rows.filter(
        ({ id }) =>
          !(
            ["preferences", "config", "profile", "list-cache"].includes(id) ||
            ["selection:", "anime-rule:", "watched:"].some((prefix) => id.startsWith(prefix))
          ),
      ),
      decodeAniListSubscription,
    );
  }
  function serviceConfigure(input: {
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
    userName: string;
  }) {
    const redirectUri = input.redirectUri ?? serviceConfig.redirectUri;
    const redirect = new URL(redirectUri);
    if (
      !["tofu://oauth/anilist", "tofu-dev://oauth/anilist"].includes(redirect.href) &&
      (redirect.protocol !== "http:" ||
        !["localhost", "127.0.0.1"].includes(redirect.hostname) ||
        !redirect.port ||
        redirect.search ||
        redirect.hash)
    ) {
      return problem(400, {
        detail: "The OAuth callback must be a local HTTP URL with an explicit port",
      });
    }
    serviceStopCallback();
    serviceConfig = {
      ...serviceConfig,
      ...input,
      clientId: input.clientId || serviceConfig.clientId,
      redirectUri,
    };
    serviceWriteState("config", JSON.stringify(serviceConfig));
    return serviceSnapshot();
  }
  const serviceConnect = Effect.fn("AniList.connect")(function* (deviceId?: string) {
    if (serviceLifecycle.closed) {
      return problem(409, { detail: "AniList unavailable" });
    }
    if (
      !serviceConfig.clientId ||
      (serviceConfig.clientId === "9037" &&
        serviceConfig.redirectUri === "tofu-dev://oauth/anilist")
    ) {
      return problem(409, {
        detail:
          "This development build needs its own AniList client. Set TOFU_ANILIST_CLIENT_ID and rebuild Tofu Dev.",
      });
    }
    if (serviceConfig.clientId === "9037" || !serviceConfig.clientSecret) {
      serviceStopCallback();
      return serviceAuthorization.connect(
        serviceConfig.clientId,
        serviceConfig.redirectUri,
        deviceId,
      );
    }
    serviceStopCallback();
    const config = { ...serviceConfig };
    const redirect = new URL(config.redirectUri);
    const state = crypto.randomUUID();
    serviceOauthState = state;

    const server = yield* Effect.result(
      Effect.try({
        catch: (cause) => cause,
        try: () =>
          Bun.serve({
            fetch: async (request) => {
              const url = new URL(request.url);
              if (
                url.pathname !== redirect.pathname ||
                url.searchParams.get("state") !== serviceOauthState ||
                serviceOauthState !== state ||
                !url.searchParams.get("code")
              ) {
                return new Response(
                  "Invalid or expired OAuth callback. Restart the connection from Tofu.",
                  { headers: { "cache-control": "no-store" }, status: 400 },
                );
              }
              serviceOauthState = null;
              const controller = new AbortController();
              serviceRequests.add(controller);
              using cleanup = new DisposableStack();
              cleanup.defer(() => {
                controller.abort();
                serviceRequests.delete(controller);
              });
              const exchanged = await Effect.runPromise(
                Effect.result(
                  http
                    .execute(
                      HttpClientRequest.post(providers.aniListToken, {
                        headers: { accept: "application/json" },
                      }).pipe(
                        HttpClientRequest.bodyJsonUnsafe({
                          client_id: config.clientId,
                          client_secret: config.clientSecret,
                          code: url.searchParams.get("code"),
                          grant_type: "authorization_code",
                          redirect_uri: config.redirectUri,
                        }),
                      ),
                    )
                    .pipe(
                      Effect.flatMap(HttpClientResponse.filterStatusOk),
                      Effect.flatMap(decodeToken),
                      Effect.timeout("15 seconds"),
                    ),
                ).pipe(Effect.scoped),
                { signal: controller.signal },
              );
              if (
                Result.isFailure(exchanged) ||
                serviceLifecycle.closed ||
                serviceConfig.clientId !== config.clientId
              ) {
                return new Response(
                  "Unable to connect AniList. Restart the connection from Tofu.",
                  { status: 502 },
                );
              }
              const configured = plugins.configure("anilist", {
                apiKey: exchanged.success.access_token,
                enabled: true,
              });
              if (configured instanceof ElysiaStatus) {
                return new Response(
                  "Unable to connect AniList. Restart the connection from Tofu.",
                  { status: configured.status },
                );
              }
              return new Response(
                "AniList connected successfully. You can close this tab and return to Tofu.",
                {
                  headers: {
                    "cache-control": "no-store",
                    "content-type": "text/plain; charset=utf-8",
                    "referrer-policy": "no-referrer",
                  },
                },
              );
            },
            hostname: "127.0.0.1",
            port: Number(redirect.port),
          }),
      }),
    );
    if (Result.isFailure(server)) {
      serviceOauthState = null;
      return problem(409, {
        detail:
          "The OAuth callback port is busy. Choose the same available port in Tofu and your AniList client.",
      });
    }
    serviceCallbackServer = server.success;
    serviceCallbackTimeout = setTimeout(() => serviceStopCallback(), 600_000);
    serviceCallbackTimeout.unref();
    const url = new URL("https://anilist.co/api/v2/oauth/authorize");
    url.searchParams.set("client_id", config.clientId);
    url.searchParams.set("redirect_uri", config.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    return { url: url.href };
  });
  function serviceStopCallback() {
    serviceAuthorization.close();
    serviceCallbackServer?.stop(true);
    serviceCallbackServer = null;
    if (serviceCallbackTimeout) {
      clearTimeout(serviceCallbackTimeout);
      serviceCallbackTimeout = null;
    }
    serviceOauthState = null;
  }
  const serviceProvider = Effect.fn("AniList.provider")(function* <Result>(
    run: (request: AniListRequest) => Effect.Effect<Result, AniListUnavailable | AniListCancelled>,
  ) {
    const controller = new AbortController();
    serviceRequests.add(controller);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        controller.abort();
        serviceRequests.delete(controller);
      }),
    );
    const { signal } = controller;
    return yield* run((call) =>
      Effect.tryPromise({
        catch: (cause) => anilistRequestError(cause, signal),
        try: (requestSignal) => call(AbortSignal.any([signal, requestSignal])),
      }),
    ).pipe(
      Effect.timeout("15 seconds"),
      Effect.catchTag("AniListUnavailable", (error) =>
        Effect.succeed(problem(502, { detail: error.message })),
      ),
      Effect.catchTag("TimeoutError", () =>
        Effect.succeed(problem(502, { detail: "AniList unavailable" })),
      ),
      Effect.catchTag("AniListCancelled", () => Effect.interrupt),
    );
  }, Effect.scoped);
  const serviceMedia = Effect.fn("AniList.media")(function* (mediaId: number) {
    if (serviceLifecycle.closed) {
      return problem(409, { detail: "AniList service closed" });
    }
    const entry = serviceEntries.find((item) => item.mediaId === mediaId);
    if (entry) {
      return entry as AniListMedia;
    }
    return yield* serviceProvider((request) =>
      Effect.gen(function* () {
        const { Media } = yield* request((signal) =>
          serviceSdk.Anime({ mediaId }, { accessToken: "", signal }),
        );
        if (!Media || Media.id !== mediaId) {
          return problem(404, { detail: "Anime not found on AniList" });
        }
        return catalogMedia(Media);
      }),
    );
  });
  const serviceAuthenticatedRequest = Effect.fn("AniList.authenticatedRequest")(function* <Result>(
    run: (
      accessToken: string,
      request: AniListRequest,
      stale: () => ReturnType<typeof serviceStaleAccount>,
    ) => Effect.Effect<Result, AniListUnavailable | AniListCancelled>,
  ) {
    serviceCheckCacheIdentity();
    if (!plugins.plugin("anilist").enabled || serviceLifecycle.closed) {
      return problem(409, { detail: "AniList plugin disabled" });
    }
    const accessToken = plugins.plugin("anilist").apiKey;
    if (!accessToken) {
      return problem(409, {
        detail: "Connect your AniList account to edit your list or favourites",
      });
    }
    const key = serviceCacheKey();
    const stale = () => serviceStaleAccount(key);
    return yield* serviceProvider((request) =>
      run(accessToken, request, stale).pipe(Effect.map((result) => stale() ?? result)),
    );
  });
  function serviceStaleAccount(key: string) {
    return serviceLifecycle.closed ||
      !plugins.plugin("anilist").enabled ||
      key !== serviceCacheKey()
      ? problem(409, { detail: "AniList account changed; reopen the anime editor" })
      : null;
  }
  // The caller's final stale check wins, so a stale account short-circuits right after reading.
  const serviceReadEditor = Effect.fn("AniList.readEditor")(function* (
    mediaId: number,
    accessToken: string,
    request: AniListRequest,
    stale: () => ReturnType<typeof serviceStaleAccount>,
  ) {
    const result = yield* request((signal) =>
      serviceSdk.Editor({ mediaId }, { accessToken, signal }),
    );
    const changed = stale();
    if (changed) {
      return changed;
    }
    if (!result.Viewer?.id || (serviceAccount && result.Viewer.id !== serviceAccount.id)) {
      return problem(409, { detail: "Reload your AniList list after changing accounts" });
    }
    const editor = editorState(result, mediaId);
    return editor instanceof ElysiaStatus ? editor : { editor, result };
  });
  const serviceEditor = Effect.fn("AniList.editor")(function* (mediaId: number) {
    return yield* serviceAuthenticatedRequest((accessToken, request, stale) =>
      serviceReadEditor(mediaId, accessToken, request, stale).pipe(
        Effect.map((read) => (read instanceof ElysiaStatus ? read : read.editor)),
      ),
    );
  });
  const serviceSaveEntry = Effect.fn("AniList.saveEntry")(function* (
    mediaId: number,
    body: AniListListUpdate,
  ) {
    return yield* serviceMutateMedia(mediaId, () =>
      serviceAuthenticatedRequest((accessToken, request, stale) =>
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
        Effect.gen(function* () {
          const read = yield* serviceReadEditor(mediaId, accessToken, request, stale);
          if (read instanceof ElysiaStatus) {
            return read;
          }
          const { editor, result } = read;
          const invalid = validateEntryUpdate(body, editor, result.Media?.episodes ?? null);
          if (invalid) {
            return invalid;
          }
          const { SaveMediaListEntry: saved } = yield* request((signal) =>
            serviceSdk.SaveEntry(
              {
                ...body,
                mediaId,
                ...(editor.entry || body.status ? {} : { status: "PLANNING" as const }),
              },
              { accessToken, signal },
            ),
          );
          const changed = stale();
          if (changed) {
            return changed;
          }
          if (!(
            saved?.media &&
            saved.mediaId === mediaId &&
            isAniListStatus(saved.status) &&
            saved.progress !== null
          )) {
            return problem(502, { detail: "AniList did not save the list entry" });
          }
          const found = new Map<number, AniListEntry>();
          collectEntries({ hasNextChunk: false, lists: [{ entries: [saved] }] }, found);
          const entry = found.get(mediaId);
          if (!entry) {
            return problem(502, { detail: "Invalid AniList list entry" });
          }
          serviceEntries = [...serviceEntries.filter((item) => item.mediaId !== mediaId), entry];
          if (body.progress !== undefined) {
            const key = `watched:${result.Viewer?.id}:${mediaId}`;
            const episodes = Array.from({ length: entry.progress }, (_, index) => index + 1);
            serviceWatched.set(key, episodes);
            serviceWriteState(key, JSON.stringify(episodes));
          }
          servicePersistEditedList();
          const rule = serviceAnimeRule(mediaId);
          if (rule) {
            const ruleSaved = yield* releaseAutomation.save(rule.id, {
              ...rule,
              afterEpisode: entry.progress,
            });
            if (ruleSaved instanceof ElysiaStatus) {
              return ruleSaved;
            }
          }
          return serviceSnapshot();
        }),
      ),
    );
  });
  function servicePersistEditedList() {
    serviceListRevision += 1;
    if (serviceCache) {
      serviceCache = { ...serviceCache, entries: serviceEntries };
      serviceWriteState("list-cache", JSON.stringify(serviceCache));
    }
    for (const subscription of serviceSubscriptions.values()) {
      subscription.nextSyncAt = Date.now();
      servicePersist(subscription);
    }
  }
  const serviceFavourite = Effect.fn("AniList.favourite")(function* (
    mediaId: number,
    enabled: boolean,
  ) {
    return yield* serviceMutateMedia(mediaId, () =>
      serviceAuthenticatedRequest((accessToken, request, stale) =>
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
        Effect.gen(function* () {
          const read = yield* serviceReadEditor(mediaId, accessToken, request, stale);
          if (read instanceof ElysiaStatus) {
            return read;
          }
          const { editor } = read;
          if (editor.isFavourite === null) {
            return problem(502, { detail: "AniList favourite state unavailable" });
          }
          if (editor.isFavourite === enabled) {
            return { isFavourite: enabled };
          }
          if (editor.isFavouriteBlocked) {
            return problem(409, { detail: "AniList does not allow favouriting this anime" });
          }
          yield* request((signal) =>
            serviceSdk.ToggleAnimeFavourite({ mediaId }, { accessToken, signal }),
          );
          const toggled = stale();
          if (toggled) {
            return toggled;
          }
          const updated = yield* serviceReadEditor(mediaId, accessToken, request, stale);
          if (updated instanceof ElysiaStatus) {
            return updated;
          }
          if (updated.editor.isFavourite !== enabled) {
            return problem(502, { detail: "AniList did not update the favourite" });
          }
          return { isFavourite: enabled };
        }),
      ),
    );
  });
  const serviceDeleteEntry = Effect.fn("AniList.deleteEntry")(function* (mediaId: number) {
    return yield* serviceMutateMedia(mediaId, () =>
      serviceAuthenticatedRequest((accessToken, request, stale) =>
        // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
        Effect.gen(function* () {
          const read = yield* serviceReadEditor(mediaId, accessToken, request, stale);
          if (read instanceof ElysiaStatus) {
            return read;
          }
          const { entry } = read.editor;
          if (entry) {
            const { DeleteMediaListEntry } = yield* request((signal) =>
              serviceSdk.DeleteEntry({ id: entry.id }, { accessToken, signal }),
            );
            const deleted = stale();
            if (deleted) {
              return deleted;
            }
            if (DeleteMediaListEntry?.deleted !== true) {
              return problem(502, { detail: "AniList did not delete the list entry" });
            }
          }
          const rule = serviceAnimeRule(mediaId);
          if (rule) {
            automation.enableRule(rule.id, false);
          }
          serviceEntries = serviceEntries.filter((item) => item.mediaId !== mediaId);
          const watchedKey = `watched:${serviceAccount?.id}:${mediaId}`;
          serviceWatched.delete(watchedKey);
          db.delete(anilistState).where(eq(anilistState.id, watchedKey)).run();
          servicePersistEditedList();
          return serviceSnapshot();
        }),
      ),
    );
  });
  const serviceAuthorize = Effect.fn("AniList.authorize")(function* (
    token: string,
    current: () => boolean,
  ) {
    const identity = yield* serviceProvider((request) =>
      request((signal) => serviceSdk.Viewer({}, { accessToken: token, signal })).pipe(
        Effect.map(({ Viewer }) => Viewer),
      ),
    );
    if (identity instanceof ElysiaStatus) {
      return identity;
    }
    if (!(identity?.id && identity.name && current()) || serviceLifecycle.closed) {
      return problem(400, { detail: "AniList authorization expired" });
    }
    plugins.configure("anilist", { apiKey: token, enabled: true });
    serviceEntries = [];
    serviceAccount = { avatar: identity.avatar, id: identity.id, name: identity.name };
    serviceWriteState("profile", JSON.stringify(serviceAccount));
    serviceConnectedUser = identity.name;
    return yield* serviceList();
  });
  const serviceReceiveAuthorizationUrl = Effect.fn("AniList.receiveAuthorizationUrl")(function* (
    input: string,
    deviceId?: string,
  ) {
    const received = yield* Effect.promise(() => serviceAuthorization.receiveUrl(input, deviceId));
    if (received instanceof ElysiaStatus) {
      return received;
    }
    return serviceSnapshot();
  });
  function serviceCancelAuthorization() {
    serviceStopCallback();
    return serviceSnapshot();
  }
  function serviceNeedsRefresh() {
    serviceCheckCacheIdentity();
    return (
      plugins.plugin("anilist").enabled &&
      !serviceLifecycle.closed &&
      Boolean(plugins.plugin("anilist").apiKey || serviceConfig.userName) &&
      Date.now() >= serviceRetryAt &&
      (!serviceCache || Date.now() - serviceCache.updatedAt >= 5 * 60_000)
    );
  }
  const serviceRefresh = Effect.fn("AniList.refresh")(function* () {
    return serviceNeedsRefresh() ? yield* serviceList() : serviceSnapshot();
  });
  const serviceList = Effect.fn("AniList.list")(function* () {
    serviceCheckCacheIdentity();
    const key = serviceCacheKey();
    if (serviceListFlight && serviceListFlight.key === key) {
      return yield* serviceListFlight.operation;
    }
    serviceRefreshError = null;
    const operation = yield* Effect.cached(
      serviceLoadList(key, plugins.plugin("anilist").apiKey).pipe(
        Effect.map((result) => {
          if (result instanceof ElysiaStatus) {
            if (key === serviceCacheKey() && !serviceLifecycle.closed) {
              serviceRefreshError = result.response.detail;
              serviceRetryAt = Date.now() + 30_000;
            }
            return result;
          }
          return serviceSnapshot();
        }),
        Effect.tapCause((cause) =>
          Effect.sync(() => {
            if (key !== serviceCacheKey() || serviceLifecycle.closed) {
              return;
            }
            const error = Cause.squash(cause);
            serviceRefreshError =
              error instanceof Error ? error.message : "Unable to refresh AniList";
            serviceRetryAt = Date.now() + 30_000;
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (serviceListFlight?.operation === operation) {
              serviceListFlight = null;
            }
          }),
        ),
      ),
    );
    serviceListFlight = { key, operation };
    return yield* operation;
  });
  const serviceLoadList = Effect.fn("AniList.loadList")(function* (key: string, token: string) {
    const revision = serviceListRevision;
    if (!plugins.plugin("anilist").enabled || serviceLifecycle.closed) {
      return problem(409, { detail: "AniList plugin disabled" });
    }
    if (!(plugins.plugin("anilist").apiKey || serviceConfig.userName)) {
      return problem(400, { detail: "Connect AniList or enter your public account name" });
    }
    // Paging, identity and staleness checks belong to one list snapshot.
    return yield* serviceProvider((request) =>
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
      Effect.gen(function* () {
        const identity = token
          ? (yield* request((signal) => serviceSdk.Viewer({}, { accessToken: token, signal })))
              .Viewer
          : (yield* request((signal) =>
              serviceSdk.User({ name: serviceConfig.userName }, { accessToken: token, signal }),
            )).User;
        if (!identity?.id) {
          return problem(404, { detail: "AniList account not found" });
        }
        const found = new Map<number, AniListEntry>();
        let more = true;
        for (let chunk = 1; more && chunk <= 30; chunk += 1) {
          // AniList chunks are sequential and must stop when hasNextChunk is false.
          const response = yield* request((signal) =>
            serviceSdk.Library({ chunk, userId: identity.id }, { accessToken: token, signal }),
          );
          const collection = response.MediaListCollection;
          if (
            !(collection && Array.isArray(collection.lists)) ||
            typeof collection.hasNextChunk !== "boolean"
          ) {
            return problem(502, { detail: "Invalid AniList list" });
          }
          more = collection.hasNextChunk;
          collectEntries(collection, found);
        }
        if (more) {
          return problem(400, { detail: "AniList list too large for a full sync" });
        }
        if (!plugins.plugin("anilist").enabled || serviceLifecycle.closed) {
          return problem(409, { detail: "AniList plugin disabled" });
        }
        if (key !== serviceCacheKey()) {
          return problem(409, { detail: "The AniList account changed during refresh" });
        }
        if (revision !== serviceListRevision) {
          return null;
        }
        serviceEntries = [...found.values()];
        serviceAccount = identity;
        serviceWriteState("profile", JSON.stringify(identity));
        serviceConnectedUser = identity.name;
        serviceCache = {
          account: identity,
          entries: serviceEntries,
          key,
          updatedAt: Date.now(),
        };
        serviceWriteState("list-cache", JSON.stringify(serviceCache));
        serviceRetryAt = 0;
        serviceRefreshError = null;
        return null;
      }),
    );
  });
  function serviceAccepted(mediaId: number) {
    return (
      serviceAccount !== null &&
      serviceSelections.get(`selection:${serviceAccount.id}:${mediaId}`) === true
    );
  }
  function serviceEntry(mediaId: number) {
    if (!plugins.plugin("anilist").enabled || serviceLifecycle.closed) {
      return problem(409, { detail: "AniList plugin disabled" });
    }
    const entry = serviceEntries.find((item) => item.mediaId === mediaId);
    if (!(entry && serviceAccount)) {
      return problem(404, { detail: "Load this anime from your AniList list first" });
    }
    return entry;
  }
  function serviceCompletedEpisodes(entry: AniListEntry) {
    const local = serviceWatched.get(`watched:${serviceAccount?.id}:${entry.mediaId}`) ?? [];
    return [
      ...new Set([...Array.from({ length: entry.progress }, (_, index) => index + 1), ...local]),
    ].sort((a, b) => a - b);
  }
  function serviceAnimeRule(mediaId: number) {
    const id =
      serviceAnimeRules.get(`anime-rule:${serviceAccount?.id}:${mediaId}`) ??
      [...serviceSubscriptions.values()]
        .filter((subscription) => subscription.userId === serviceAccount?.id)
        .flatMap((subscription) => subscription.bindings)
        .find((binding) => binding.mediaId === mediaId)?.ruleId;
    return id ? automation.ruleSnapshot(id) : undefined;
  }
  function servicePrepareAutomation(mediaId: number, draft: AutomationDraft) {
    const entry = serviceEntry(mediaId);
    if (entry instanceof ElysiaStatus) {
      return entry;
    }
    const accountId = serviceAccount?.id;
    if (accountId === undefined) {
      return problem(404, { detail: "Load this anime from your AniList list first" });
    }
    return {
      accountId,
      draft: {
        ...draft,
        afterEpisode: entry.progress,
        aliases: entry.aliases,
        anilistId: entry.mediaId,
        episodeCount: entry.episodes ?? undefined,
        title: entry.title,
      },
      id: serviceAnimeRule(mediaId)?.id ?? null,
      key: `anime-rule:${accountId}:${mediaId}`,
    };
  }
  function serviceWriteAutomationLink(
    tx: DatabaseConnection,
    input: { accountId: number; key: string },
    ruleId: string,
  ) {
    if (serviceLifecycle.closed || serviceAccount?.id !== input.accountId) {
      return problem(409, { detail: "AniList account changed; reload your list" });
    }
    serviceWriteState(input.key, JSON.stringify(ruleId), tx);
    return null;
  }
  const serviceCompleteEpisode = Effect.fn("AniList.completeEpisode")(function* (
    mediaId: number,
    episode: number,
    completed: boolean,
    expectedAccountId?: number,
  ) {
    return yield* serviceMutateMedia(mediaId, () =>
      serviceUpdateEpisode(mediaId, episode, completed, expectedAccountId),
    );
  });
  const serviceMutateMedia = Effect.fn("AniList.mutateMedia")(function* <Result>(
    mediaId: number,
    run: () => Effect.Effect<Result>,
  ) {
    const previous = serviceEpisodeRuns.get(mediaId);
    const reservation = Promise.withResolvers<void>();
    serviceEpisodeRuns.set(mediaId, reservation.promise);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (serviceEpisodeRuns.get(mediaId) === reservation.promise) {
          serviceEpisodeRuns.delete(mediaId);
        }
        reservation.resolve();
      }),
    );
    if (previous) {
      yield* Effect.promise(() => previous);
    }
    return yield* run();
  }, Effect.scoped);
  const serviceUpdateEpisode = Effect.fn("AniList.updateEpisode")(function* (
    mediaId: number,
    episode: number,
    completed: boolean,
    expectedAccountId?: number,
  ) {
    if (expectedAccountId !== undefined && serviceAccount?.id !== expectedAccountId) {
      return problem(409, { detail: "AniList account changed; reopen the player from your list" });
    }
    if (!plugins.plugin("anilist").enabled || serviceLifecycle.closed) {
      return problem(409, { detail: "AniList plugin disabled" });
    }
    const entry = serviceEntries.find((item) => item.mediaId === mediaId);
    if (!(entry && serviceAccount)) {
      return problem(404, { detail: "Load this anime from your AniList list first" });
    }
    const accessToken = plugins.plugin("anilist").apiKey;
    if (!accessToken) {
      return problem(409, { detail: "Connect your AniList account to sync episode progress" });
    }
    if (entry.episodes !== null && episode > entry.episodes) {
      return problem(400, { detail: "Episode exceeds the anime episode count" });
    }
    const accountId = serviceAccount.id;
    const watched = new Set(serviceCompletedEpisodes(entry));
    if (completed) {
      watched.add(episode);
    } else {
      watched.delete(episode);
    }
    let progress = 0;
    while (watched.has(progress + 1)) {
      progress += 1;
    }
    return yield* serviceProvider((request) =>
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
      Effect.gen(function* () {
        const { Viewer } = yield* request((signal) =>
          serviceSdk.Viewer({}, { accessToken, signal }),
        );
        if (Viewer?.id !== accountId || plugins.plugin("anilist").apiKey !== accessToken) {
          return problem(409, { detail: "Reload your AniList list after changing accounts" });
        }
        if (progress !== entry.progress) {
          const { SaveMediaListEntry } = yield* request((signal) =>
            serviceSdk.SaveProgress({ mediaId, progress }, { accessToken, signal }),
          );
          if (SaveMediaListEntry?.progress !== progress) {
            return problem(502, { detail: "AniList did not save the episode progress" });
          }
        }
        // Shutdown can change the lifecycle while provider effects are suspended.
        if (
          serviceLifecycle.closed ||
          !plugins.plugin("anilist").enabled ||
          serviceAccount?.id !== accountId
        ) {
          return problem(409, {
            detail: "AniList account changed during episode sync; reload the list",
          });
        }
        const key = `watched:${accountId}:${mediaId}`;
        const episodes = [...watched].sort((a, b) => a - b);
        serviceWatched.set(key, episodes);
        serviceWriteState(key, JSON.stringify(episodes));
        serviceEntries = serviceEntries.map((item) =>
          item.mediaId === mediaId ? { ...item, progress } : item,
        );
        serviceListRevision += 1;
        if (serviceCache) {
          serviceCache = { ...serviceCache, entries: serviceEntries };
          serviceWriteState("list-cache", JSON.stringify(serviceCache));
        }
        const rule = serviceAnimeRule(mediaId);
        if (rule) {
          const saved = yield* releaseAutomation.save(rule.id, {
            ...rule,
            afterEpisode: progress,
          });
          if (saved instanceof ElysiaStatus) {
            return saved;
          }
        }
        for (const subscription of serviceSubscriptions.values()) {
          subscription.nextSyncAt = Date.now();
          servicePersist(subscription);
        }
        return serviceSnapshot();
      }),
    );
  });
  function servicePreviewThreads(basePath: string, statuses: AniListStatus[]) {
    if (!isAbsolute(basePath)) {
      return problem(400, { detail: "Enter an absolute root folder path" });
    }
    const { destinations } = engine.snapshot(null, false);
    const trackedStatuses = new Set(statuses);
    return serviceEntries
      .filter((entry) => trackedStatuses.has(entry.status) && serviceAccepted(entry.mediaId))
      .map((entry): AniListThreadProposal => {
        const folder = animeFolder(entry);
        const collision = serviceEntries.some(
          (other) => other.mediaId !== entry.mediaId && animeFolder(other) === folder,
        );
        const downloadPath = join(basePath, collision ? `${folder}-${entry.mediaId}` : folder);
        const existing = destinations.find(
          (destination) => destination.downloadPath === downloadPath,
        );
        return {
          destinationId: existing?.id ?? null,
          downloadPath,
          mediaId: entry.mediaId,
          name: existing?.name ?? entry.title,
        };
      });
  }
  function serviceWriteSelection(tx: DatabaseConnection, mediaIds: number[], enabled: boolean) {
    const selectedIds = new Set(mediaIds);
    if (
      !serviceAccount ||
      mediaIds.some((id) => !serviceEntries.some((entry) => entry.mediaId === id))
    ) {
      return problem(400, { detail: "Load the AniList list before choosing its titles" });
    }
    for (const mediaId of mediaIds) {
      serviceWriteState(`selection:${serviceAccount.id}:${mediaId}`, JSON.stringify(enabled), tx);
    }
    for (const current of serviceSubscriptions.values()) {
      const subscription = structuredClone(current);
      for (const binding of subscription.bindings) {
        if (!enabled && selectedIds.has(binding.mediaId)) {
          automation.enableRule(binding.ruleId, false, tx);
          binding.active = false;
        }
      }
      subscription.nextSyncAt = Date.now();
      serviceWriteState(subscription.id, JSON.stringify(subscription), tx);
    }
    return { enabled, mediaIds };
  }
  function servicePersist(subscription: AniListSubscription, connection?: DatabaseConnection) {
    serviceSubscriptions.set(subscription.id, subscription);
    serviceWriteState(subscription.id, JSON.stringify(subscription), connection);
  }
  function serviceReassignDestination(id: string, connection?: DatabaseConnection) {
    for (const subscription of serviceSubscriptions.values()) {
      if (subscription.template.destinationId === id) {
        subscription.template.destinationId = "default";
      }
      if (subscription.organization?.mode === "per-anime") {
        for (const override of subscription.organization.overrides) {
          if (override.destinationId === id) {
            override.destinationId = "default";
          }
        }
      }
      servicePersist(subscription, connection);
    }
  }
  function serviceWriteSubscription(
    tx: DatabaseConnection,
    input: Pick<
      AniListSubscription,
      "template" | "statuses" | "enabled" | "intervalMinutes" | "organization"
    >,
  ) {
    const { destinations } = engine.snapshot(null, false);
    if (!destinations.some((destination) => destination.id === input.template.destinationId)) {
      return problem(400, { detail: "Unknown destination" });
    }
    if (input.organization?.mode === "per-anime") {
      const preview = servicePreviewThreads(input.organization.basePath, input.statuses);
      if (preview instanceof ElysiaStatus) {
        return preview;
      }
      const ids = new Set<number>();
      for (const override of input.organization.overrides) {
        if (
          ids.has(override.mediaId) ||
          !override.name.trim() ||
          !isAbsolute(override.downloadPath) ||
          (override.destinationId !== null &&
            !destinations.some((destination) => destination.id === override.destinationId))
        ) {
          return problem(400, { detail: "Check the proposed names, folders, and threads" });
        }
        ids.add(override.mediaId);
      }
    }
    const subscription: AniListSubscription = {
      ...input,
      bindings: [],
      error: null,
      id: crypto.randomUUID(),
      lastSyncAt: null,
      nextSyncAt: Date.now(),
      userId: serviceAccount?.id,
    };
    serviceWriteState(subscription.id, JSON.stringify(subscription), tx);
    return subscription;
  }
  const serviceSync = Effect.fn("AniList.sync")(function* (id: string) {
    const pending = serviceRuns.get(id);
    if (pending) {
      return yield* pending;
    }
    const subscription = serviceSubscriptions.get(id);
    if (!subscription) {
      return problem(404, { detail: "Unknown AniList tracking" });
    }
    const task = yield* Effect.cached(
      serviceReconcile(subscription).pipe(
        Effect.tap((result) =>
          Effect.sync(() => {
            if (
              result instanceof ElysiaStatus &&
              !serviceLifecycle.closed &&
              serviceSubscriptions.get(id) === subscription
            ) {
              subscription.error = "AniList sync interrupted; retry or check the connection";
              subscription.nextSyncAt = Date.now() + 60_000;
              servicePersist(subscription);
            }
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (serviceRuns.get(id) === task) {
              serviceRuns.delete(id);
            }
          }),
        ),
      ),
    );
    serviceRuns.set(id, task);
    return yield* task;
  });
  function serviceCurrent(subscription: AniListSubscription) {
    return (
      !serviceLifecycle.closed &&
      plugins.plugin("anilist").enabled &&
      subscription.enabled &&
      serviceSubscriptions.get(subscription.id) === subscription
    );
  }
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
  const serviceDestinationId = Effect.fn("AniList.destinationId")(function* (
    subscription: AniListSubscription,
    entry: AniListEntry,
  ) {
    const { organization } = subscription;
    if (organization?.mode !== "per-anime") {
      return subscription.template.destinationId;
    }
    const preview = servicePreviewThreads(organization.basePath, subscription.statuses);
    const proposal =
      organization.overrides.find((item) => item.mediaId === entry.mediaId) ??
      (preview instanceof ElysiaStatus
        ? undefined
        : preview.find((item) => item.mediaId === entry.mediaId));
    if (!proposal) {
      return problem(400, { detail: "Thread proposal not found" });
    }
    if (proposal.destinationId !== null) {
      if (
        !engine
          .snapshot(null, false)
          .destinations.some((destination) => destination.id === proposal.destinationId)
      ) {
        return problem(400, { detail: "The selected thread no longer exists" });
      }
      return proposal.destinationId;
    }
    const downloadPath = resolve(proposal.downloadPath);
    const existing = engine
      .snapshot(null, false)
      .destinations.find((destination) => destination.downloadPath === downloadPath);
    if (existing) {
      return existing.id;
    }
    const pending = serviceDestinationRuns.get(downloadPath);
    if (pending) {
      const destination = yield* Effect.promise(() => pending);
      return destination instanceof ElysiaStatus ? destination : destination.id;
    }
    const task = engine.saveDestination(null, { downloadPath, name: proposal.name });
    serviceDestinationRuns.set(downloadPath, task);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => serviceDestinationRuns.delete(downloadPath)),
    );
    const created = yield* Effect.promise(() => task);
    return created instanceof ElysiaStatus ? created : created.id;
  }, Effect.scoped);
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
  const serviceFollow = Effect.fn("AniList.follow")(function* (
    subscription: AniListSubscription,
    entry: AniListEntry,
  ) {
    const binding = subscription.bindings.find((item) => item.mediaId === entry.mediaId);
    const previous =
      serviceAnimeRule(entry.mediaId) ??
      (binding ? automation.ruleSnapshot(binding.ruleId) : undefined);
    const template = previous ?? subscription.template;
    const overridden = serviceAnimeRules.has(`anime-rule:${serviceAccount?.id}:${entry.mediaId}`);
    const destinationId =
      previous?.destinationId ?? (yield* serviceDestinationId(subscription, entry));
    if (destinationId instanceof ElysiaStatus) {
      return destinationId;
    }
    if (!(serviceCurrent(subscription) && serviceAccepted(entry.mediaId))) {
      return;
    }
    const rule = yield* releaseAutomation.save(
      previous?.id ?? null,
      {
        ...template,
        afterEpisode: entry.progress,
        aliases: entry.aliases,
        anilistId: entry.mediaId,
        destinationId,
        enabled:
          previous && (overridden || binding?.active)
            ? previous.enabled
            : subscription.template.enabled,
        episodeCount: entry.episodes ?? undefined,
        query: previous?.query ?? `Download "${entry.title}". ${subscription.template.query}`,
        title: entry.title,
      },
      { key: `anime-rule:${serviceAccount?.id}:${entry.mediaId}`, ownerId: "tofu.anilist" },
    );
    if (rule instanceof ElysiaStatus) {
      return rule;
    }
    if (binding) {
      binding.ruleId = rule.id;
      binding.active = true;
    } else {
      subscription.bindings.push({ active: true, mediaId: entry.mediaId, ruleId: rule.id });
    }
    if (!(serviceCurrent(subscription) && serviceAccepted(entry.mediaId))) {
      automation.enableRule(rule.id, false);
      return;
    }
    servicePersist(subscription);
    const ran = yield* releaseAutomation.run(rule.id);
    return ran instanceof ElysiaStatus ? ran : undefined;
  });
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
  const serviceReconcile = Effect.fn("AniList.reconcile")(function* (
    subscription: AniListSubscription,
  ) {
    if (!(subscription.enabled && plugins.plugin("anilist").enabled) || serviceLifecycle.closed) {
      return serviceSnapshot();
    }
    const listed = yield* serviceList();
    if (listed instanceof ElysiaStatus) {
      return listed;
    }
    const { entries } = listed;
    if (!serviceCurrent(subscription)) {
      return serviceSnapshot();
    }
    if (subscription.userId !== undefined && subscription.userId !== serviceAccount?.id) {
      servicePause(subscription);
      return problem(409, { detail: "This tracking belongs to another AniList account" });
    }
    subscription.userId = serviceAccount?.id;
    const trackedStatuses = new Set(subscription.statuses);
    const selected = entries.filter(
      (entry) => trackedStatuses.has(entry.status) && serviceAccepted(entry.mediaId),
    );
    for (const entry of selected) {
      if (
        !plugins.plugin("anilist").enabled ||
        serviceLifecycle.closed ||
        serviceSubscriptions.get(subscription.id) !== subscription
      ) {
        break;
      }
      // preserve each title binding before running the next rule.
      const followed = yield* serviceFollow(subscription, entry);
      if (followed instanceof ElysiaStatus) {
        return followed;
      }
    }
    if (serviceLifecycle.closed || serviceSubscriptions.get(subscription.id) !== subscription) {
      return serviceSnapshot();
    }
    for (const binding of subscription.bindings) {
      if (!selected.some((entry) => entry.mediaId === binding.mediaId)) {
        automation.enableRule(binding.ruleId, false);
        binding.active = false;
      }
    }
    subscription.lastSyncAt = Date.now();
    subscription.nextSyncAt = subscription.lastSyncAt + subscription.intervalMinutes * 60_000;
    subscription.error = null;
    servicePersist(subscription);
    return serviceSnapshot();
  });
  function serviceWriteToggle(tx: DatabaseConnection, id: string, enabled: boolean) {
    const current = serviceSubscriptions.get(id);
    if (!current) {
      return problem(404, { detail: "Unknown AniList tracking" });
    }
    const subscription = {
      ...structuredClone(current),
      enabled,
      nextSyncAt: Date.now(),
    };
    if (!enabled) {
      for (const binding of subscription.bindings) {
        automation.enableRule(binding.ruleId, false, tx);
        binding.active = false;
      }
    }
    serviceWriteState(id, JSON.stringify(subscription), tx);
    return { enabled, id };
  }
  function serviceDeleteSubscription(tx: DatabaseConnection, id: string) {
    const subscription = serviceSubscriptions.get(id);
    if (!subscription) {
      return problem(404, { detail: "Unknown AniList tracking" });
    }
    for (const binding of subscription.bindings) {
      automation.enableRule(binding.ruleId, false, tx);
    }
    tx.delete(anilistState).where(eq(anilistState.id, id)).run();
    return { id, ok: true };
  }
  function servicePause(subscription: AniListSubscription) {
    for (const binding of subscription.bindings) {
      automation.enableRule(binding.ruleId, false);
      binding.active = false;
    }
    servicePersist(subscription);
  }
  function serviceSuspend() {
    serviceStopCallback();
    for (const controller of serviceRequests) {
      controller.abort();
    }
    for (const subscription of serviceSubscriptions.values()) {
      servicePause(subscription);
    }
  }
  const serviceStart = Effect.fn("AniList.start")(function* () {
    if (serviceLifecycle.started || serviceLifecycle.closed) {
      return;
    }
    serviceLifecycle.started = true;
    yield* serviceTick(true);
    if (serviceLifecycle.closed) {
      return;
    }
    const poll = serviceTick(false).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          if (Cause.hasInterruptsOnly(cause)) {
            return;
          }
          const log = createLogger({
            component: "anilist",
            error: Cause.squash(cause),
            operation: "poll",
          });
          log.setLevel("error");
          log.emit();
        }),
      ),
    );
    serviceTimer = yield* Effect.forkIn(
      poll.pipe(
        Effect.repeat(Schedule.spaced("15 seconds")),
        Effect.delay("15 seconds"),
        Effect.asVoid,
      ),
      scope,
    );
  });
  const serviceTick = Effect.fn("AniList.tick")(function* (force: boolean) {
    if (serviceLifecycle.closed) {
      return;
    }
    yield* Effect.all(
      [...serviceSubscriptions.values()]
        .filter(
          (subscription) =>
            subscription.enabled &&
            (force || subscription.nextSyncAt === null || subscription.nextSyncAt <= Date.now()),
        )
        .map((subscription) => serviceSync(subscription.id)),
      { concurrency: "unbounded" },
    );
  });
  const serviceClose = Effect.fn("AniList.close")(function* () {
    serviceLifecycle.closed = true;
    if (serviceTimer) {
      yield* Fiber.interrupt(serviceTimer);
      serviceTimer = null;
    }
    serviceStopCallback();
    for (const controller of serviceRequests) {
      controller.abort();
    }
    yield* Effect.all(
      [
        ...serviceRuns.values(),
        ...Array.from(serviceEpisodeRuns.values(), (promise) => Effect.promise(() => promise)),
        ...(serviceListFlight ? [serviceListFlight.operation] : []),
      ].map(Effect.exit),
      { concurrency: "unbounded" },
    );
  });

  serviceAuthorization = new AniListAuthorization((token, current) =>
    Effect.runPromise(serviceAuthorize(token, current)),
  );
  serviceRestore();
  if (
    client &&
    (serviceConfig.clientId === "9037" || serviceConfig.redirectUri.startsWith("tofu"))
  ) {
    serviceConfig = { ...serviceConfig, ...client, clientSecret: "" };
  } else if (
    serviceConfig.clientId === "9037" &&
    serviceConfig.redirectUri === "http://localhost:3000/"
  ) {
    serviceConfig.redirectUri = "tofu://oauth/anilist";
    serviceConfig.clientSecret = "";
  }
  serviceCheckCacheIdentity();
  const restoredCache = serviceCache as AniListCache | null;
  if (restoredCache) {
    serviceEntries = restoredCache.entries;
    serviceAccount = restoredCache.account;
    serviceConnectedUser = restoredCache.account.name;
  }
  yield* Effect.addFinalizer(() => serviceClose());
  return {
    account: () => serviceAccount,
    authenticatedRequest: serviceAuthenticatedRequest,
    cacheKey: serviceCacheKey,
    cancelAuthorization: serviceCancelAuthorization,
    close: serviceClose,
    closed: () => serviceLifecycle.closed,
    completeEpisode: serviceCompleteEpisode,
    configure: serviceConfigure,
    connect: serviceConnect,
    deleteEntry: serviceDeleteEntry,
    deleteSubscription: serviceDeleteSubscription,
    editor: serviceEditor,
    entries: () => serviceEntries,
    favourite: serviceFavourite,
    list: serviceList,
    media: serviceMedia,
    needsRefresh: serviceNeedsRefresh,
    prepareAutomation: servicePrepareAutomation,
    previewThreads: servicePreviewThreads,
    reassignDestination: serviceReassignDestination,
    receiveAuthorizationUrl: serviceReceiveAuthorizationUrl,
    refresh: serviceRefresh,
    refreshState: serviceRefreshState,
    saveEntry: serviceSaveEntry,
    provider: serviceProvider,
    sdk: serviceSdk,
    snapshot: serviceSnapshot,
    start: serviceStart,
    suspend: serviceSuspend,
    sync: serviceSync,
    writeAutomationLink: serviceWriteAutomationLink,
    writePreferences: serviceWritePreferences,
    writeSelection: serviceWriteSelection,
    writeSubscription: serviceWriteSubscription,
    writeToggle: serviceWriteToggle,
  };
});

export const aniListLayer = Layer.effect(AniList, make);
