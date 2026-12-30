import { furinInvalidate } from "@teyik0/furin";
import { furinSync } from "@teyik0/furin/sync";
import { Cause, Effect, Queue, Stream } from "effect";
import { Elysia, ElysiaStatus, problem, sse } from "elysia";
import { createLogger } from "evlog";

import { sync } from "../../../sync";
import { httpPolicyPlugin } from "../../lib/http-policy";
import { accessPlugin } from "../access/plugin";
import { draft } from "../automation/model";
import { automationServicePlugin, releaseAutomationPlugin } from "../automation/plugin";
import { storageRootsServicePlugin } from "../destinations/plugin";
import type { FeedRelease } from "../discovery/model";
import type { AniListCatalogFilters } from "./helpers/catalog";
import { catalogSchema } from "./helpers/catalog";
import {
  aniListConfigurationSchema,
  aniListEntrySchema,
  aniListPreferencesSchema,
  authorizationCallbackSchema,
  enabledSchema,
  episodeCompletionSchema,
  episodeParamsSchema,
  mediaParamsSchema,
  notificationsSchema,
  subscriptionSchema,
  threadPreviewSchema,
} from "./model";
import { anilistServicePlugin } from "./plugin";
import type { AniListReleaseSearch } from "./services/release-search";

const invalidateLibrary = { path: "/anilist", type: "page" } as const;
export const anilistPlugin = new Elysia({
  name: "tofu-anilist-api",
  prefix: "/anilist",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(anilistServicePlugin)
  .use(automationServicePlugin)
  .use(releaseAutomationPlugin)
  .use(storageRootsServicePlugin)
  .use(furinSync(sync))
  .use(furinInvalidate())
  .use(accessPlugin)
  .use(httpPolicyPlugin)
  // The AniList account, list and automation belong to the server owner.
  .guard({ administration: true })
  .get("/", {}, ({ anilist, defer }) => {
    if (anilist.needsRefresh()) {
      defer(async () => {
        await Effect.runPromise(
          anilist.refresh().pipe(
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                if (Cause.hasInterruptsOnly(cause)) {
                  return;
                }
                const log = createLogger({
                  component: "anilist",
                  error: Cause.squash(cause),
                  operation: "refresh",
                });
                log.setLevel("error");
                log.emit();
              }),
            ),
          ),
        );
      });
    }
    return anilist.snapshot();
  })
  .get("/notifications", { query: notificationsSchema }, ({ anilistNotifications, query }) =>
    Effect.runPromise(anilistNotifications.notifications(query)),
  )
  .get("/notifications/status", {}, ({ anilistNotifications }) =>
    anilistNotifications.notificationStatus(),
  )
  .post("/notifications/check", { idempotent: false }, ({ anilistNotifications }) =>
    Effect.runPromise(anilistNotifications.checkNotifications(true)),
  )
  .post("/notifications/read", {}, ({ anilistNotifications }) =>
    Effect.runPromise(anilistNotifications.notifications({ category: "all", page: 1 }, true)),
  )
  .post("/catalog", { body: catalogSchema }, ({ anilistCatalog, body }) =>
    Effect.runPromise(anilistCatalog.catalog(body as AniListCatalogFilters)),
  )
  .get("/catalog/options", ({ anilistCatalog }) =>
    Effect.runPromise(anilistCatalog.catalogOptions()),
  )
  .get("/entries/:mediaId/editor", { params: mediaParamsSchema }, ({ anilist, params }) =>
    Effect.runPromise(anilist.editor(params.mediaId)),
  )
  .put(
    "/entries/:mediaId/editor",
    {
      body: aniListEntrySchema,
      params: mediaParamsSchema,
    },
    ({ anilist, params, body, invalidate }) => {
      invalidate(invalidateLibrary);
      return Effect.runPromise(anilist.saveEntry(params.mediaId, body));
    },
  )
  .put(
    "/entries/:mediaId/favourite",
    {
      body: enabledSchema,
      params: mediaParamsSchema,
    },
    ({ anilist, params, body, invalidate }) => {
      invalidate(invalidateLibrary);
      return Effect.runPromise(anilist.favourite(params.mediaId, body.enabled));
    },
  )
  .delete(
    "/entries/:mediaId/editor",
    {
      params: mediaParamsSchema,
    },
    ({ anilist, params, invalidate }) => {
      invalidate(invalidateLibrary);
      return Effect.runPromise(anilist.deleteEntry(params.mediaId));
    },
  )
  .post(
    "/entries/:mediaId/releases/stream",
    { noStore: true, params: mediaParamsSchema },
    async function* ({ anilistReleases, params, request }) {
      const stream = Stream.callback<
        | { type: "progress"; releases: FeedRelease[] }
        | { type: "complete"; result: AniListReleaseSearch }
        | { type: "error"; status: number; detail: string }
      >((queue) =>
        Effect.gen(function* () {
          const result = yield* anilistReleases.releases(params.mediaId, (releases) => {
            Queue.offerUnsafe(queue, { releases, type: "progress" });
          });
          if (result instanceof ElysiaStatus) {
            Queue.offerUnsafe(queue, {
              detail: result.response.detail,
              status: result.status,
              type: "error",
            });
          } else {
            Queue.offerUnsafe(queue, { result, type: "complete" });
          }
          Queue.endUnsafe(queue);
        }),
      );
      const iterator = Stream.toAsyncIterable(stream)[Symbol.asyncIterator]();
      await using cleanup = new AsyncDisposableStack();
      cleanup.defer(async () => {
        await iterator.return?.();
      });
      while (true) {
        // biome-ignore lint/performance/noAwaitInLoops: Consume and forward each incremental search update in order.
        const next = await Effect.runPromise(
          Effect.tryPromise({ catch: (cause) => cause, try: () => iterator.next() }),
          { signal: request.signal },
        );
        if (next.done) {
          return;
        }
        yield sse({ data: next.value });
      }
    },
  )
  .post(
    "/entries/:mediaId/releases",
    { params: mediaParamsSchema },
    ({ anilistReleases, params }) => Effect.runPromise(anilistReleases.releases(params.mediaId)),
  )
  .put(
    "/entries/:mediaId/automation",
    {
      body: draft,
      params: mediaParamsSchema,
    },
    async ({ anilist, automation, releaseAutomation, params, body, mutation, invalidate }) => {
      invalidate({ path: "/", type: "layout" });
      const input = anilist.prepareAutomation(params.mediaId, body);
      if (input instanceof ElysiaStatus) {
        return input;
      }
      const prepared = await Effect.runPromise(
        releaseAutomation.prepareRule(input.id, input.draft, {
          key: input.key,
          ownerId: "tofu.anilist",
        }),
      );
      if (prepared instanceof ElysiaStatus) {
        return prepared;
      }
      const result = await mutation((tx) => {
        const rule = releaseAutomation.writeRule(tx, prepared);
        if (rule instanceof ElysiaStatus) {
          return rule;
        }
        return anilist.writeAutomationLink(tx, input, rule.id) ?? rule;
      });
      automation.refreshState();
      anilist.refreshState();
      return result;
    },
  )
  .put(
    "/entries/:mediaId/episodes/:episode",
    {
      body: episodeCompletionSchema,
      params: episodeParamsSchema,
    },
    ({ anilist, params, body, invalidate }) => {
      invalidate(invalidateLibrary);
      return Effect.runPromise(
        anilist.completeEpisode(params.mediaId, params.episode, body.completed, body.accountId),
      );
    },
  )
  .put(
    "/preferences",
    {
      body: aniListPreferencesSchema,
    },
    async ({ anilist, body, mutation, invalidate }) => {
      invalidate({ path: "/", type: "layout" });
      const result = await mutation((tx) => anilist.writePreferences(tx, body.visibleStatuses));
      anilist.refreshState();
      return result;
    },
  )
  .post(
    "/threads/preview",
    {
      body: threadPreviewSchema,
    },
    ({ anilist, body }) => anilist.previewThreads(body.basePath, body.statuses),
  )
  .put(
    "/entries/:mediaId",
    {
      body: enabledSchema,
      params: mediaParamsSchema,
    },
    async ({ anilist, automation, params, body, mutation, invalidate }) => {
      invalidate({ path: "/", type: "layout" });
      const result = await mutation((tx) =>
        anilist.writeSelection(tx, [params.mediaId], body.enabled),
      );
      automation.refreshState();
      anilist.refreshState();
      return result;
    },
  )
  .put(
    "/",
    {
      body: aniListConfigurationSchema,
    },
    ({ anilist, body, invalidate }) => {
      invalidate(invalidateLibrary);
      return anilist.configure(body);
    },
  )
  .post("/connect", ({ anilist, caller, invalidate }) => {
    invalidate(invalidateLibrary);
    if (caller.kind === "device" && caller.device.kind !== "desktop") {
      return problem(409, {
        detail:
          "Start AniList authorization in a paired Tofu desktop app or the server's own desktop window",
      });
    }
    return Effect.runPromise(
      anilist.connect(caller.kind === "device" ? caller.device.id : undefined),
    );
  })
  .post(
    "/callback",
    { body: authorizationCallbackSchema },
    ({ anilist, body, caller, invalidate }) => {
      invalidate(invalidateLibrary);
      return Effect.runPromise(
        anilist.receiveAuthorizationUrl(
          body.url,
          caller.kind === "device" ? caller.device.id : undefined,
        ),
      );
    },
  )
  .post(
    "/oauth/remote-callback",
    { body: authorizationCallbackSchema },
    ({ anilist, body, caller, invalidate }) => {
      invalidate(invalidateLibrary);
      return Effect.runPromise(
        anilist.receiveAuthorizationUrl(
          body.url,
          caller.kind === "device" ? caller.device.id : undefined,
        ),
      );
    },
  )
  .delete("/connect", {}, ({ anilist, invalidate }) => {
    invalidate(invalidateLibrary);
    return anilist.cancelAuthorization();
  })
  .post("/list", {}, ({ anilist, invalidate }) => {
    invalidate(invalidateLibrary);
    return Effect.runPromise(anilist.list());
  })
  .post(
    "/subscriptions",
    {
      body: subscriptionSchema,
    },
    async ({ anilist, body, caller, mutation, invalidate, storageRoots }) => {
      if (caller.kind !== "owner" && body.organization?.mode === "per-anime") {
        const { basePath, overrides } = body.organization;
        const allowed = await Effect.runPromise(
          Effect.forEach([basePath, ...overrides.map((item) => item.downloadPath)], (path) =>
            storageRoots.contains(path).pipe(Effect.orElseSucceed(() => false)),
          ),
        );
        if (!allowed.every(Boolean)) {
          return problem(403, { detail: "Choose folders inside the server's storage locations" });
        }
      }
      invalidate({ path: "/", type: "layout" });
      const result = await mutation((tx) => anilist.writeSubscription(tx, body));
      anilist.refreshState();
      return result;
    },
  )
  .post("/subscriptions/:id/sync", {}, ({ anilist, params, invalidate }) => {
    invalidate(invalidateLibrary);
    return Effect.runPromise(anilist.sync(params.id));
  })
  .put(
    "/subscriptions/:id",
    {
      body: enabledSchema,
    },
    async ({ anilist, automation, params, body, mutation, invalidate }) => {
      invalidate({ path: "/", type: "layout" });
      const result = await mutation((tx) => anilist.writeToggle(tx, params.id, body.enabled));
      automation.refreshState();
      anilist.refreshState();
      return result;
    },
  )
  .delete(
    "/subscriptions/:id",
    {},
    async ({ anilist, automation, params, mutation, invalidate }) => {
      invalidate({ path: "/", type: "layout" });
      const result = await mutation((tx) => anilist.deleteSubscription(tx, params.id));
      automation.refreshState();
      anilist.refreshState();
      return result;
    },
  );
