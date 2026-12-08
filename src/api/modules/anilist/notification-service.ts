import type { SyncRuntimeOptions } from "@teyik0/furin/sync";
import { invalidateSync } from "@teyik0/furin/sync";
import { Cause, Context, Effect, Fiber, Layer } from "effect";
import { ElysiaStatus, problem } from "elysia";
import { createLogger } from "evlog";

import { operationLog } from "../../lib/logger.plugin";
import type { EpisodeSource } from "../linked-libraries/availability";
import { findEpisodeSources } from "../linked-libraries/availability";
import { Plugins } from "../plugins/service";
import { TorrentClient } from "../torrents/layer";
import type { AniListRequest } from "./graphql/transport";
import type { NotificationFilters } from "./model";
import {
  notificationAvailabilityQueries,
  notificationTypes,
  notificationView,
} from "./notifications";
import { AniList } from "./service";

/** The AniList inbox and its background unread-state polling. */
const make = Effect.gen(function* () {
  const anilist = yield* AniList;
  const engine = yield* TorrentClient;
  const plugins = yield* Plugins;
  const scope = yield* Effect.scope;

  let timer: Fiber.Fiber<void> | null = null;
  let started = false;
  let sync: SyncRuntimeOptions | null = null;
  let key: string | null = null;
  let signature: string | null = null;
  let ids = new Set<number>();
  let hasUpdates = false;
  let revision = 0;
  let readRevision = 0;
  let checkedAt = 0;
  let nextCheckAt = 0;
  let backoff = 0;
  let dirty = false;
  let flight: {
    key: string;
    operation: ReturnType<typeof poll>;
  } | null = null;

  const read = Effect.fn("AniListNotifications.read")(function* (
    filters: NotificationFilters,
    reset: boolean,
    accessToken: string,
    request: AniListRequest,
  ) {
    const result = yield* request((signal) =>
      anilist.sdk.Notifications(
        { page: filters.page, reset, types: notificationTypes[filters.category] },
        { accessToken, signal },
      ),
    );
    if (
      !(result.Viewer && result.Page?.notifications && result.Page.pageInfo) ||
      result.Page.pageInfo.hasNextPage === null ||
      result.Viewer.unreadNotificationCount === null
    ) {
      return problem(502, { detail: "Invalid AniList notifications" });
    }
    const account = anilist.account();
    if (account && result.Viewer.id !== account.id) {
      return problem(409, { detail: "Reload your AniList list after changing accounts" });
    }
    const notifications = result.Page.notifications.flatMap((notification) =>
      notification && "id" in notification ? [notificationView(notification)] : [],
    );

    return {
      hasNextPage: result.Page.pageInfo.hasNextPage,
      notifications,
      page: filters.page,
      unreadCount: reset ? 0 : result.Viewer.unreadNotificationCount,
    };
  });

  const notifications = Effect.fn("AniListNotifications.notifications")(function* (
    filters: NotificationFilters,
    reset = false,
  ) {
    return yield* anilist.authenticatedRequest((accessToken, request) =>
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keep authorization, read state and local availability in one authenticated operation.
      Effect.gen(function* () {
        const inbox = yield* read(filters, reset, accessToken, request);
        if (inbox instanceof ElysiaStatus) {
          return inbox;
        }
        if (reset) {
          readRevision += 1;
          hasUpdates = false;
          revision += 1;
          dirty = true;
          yield* publish();
        }
        const queries = notificationAvailabilityQueries(inbox.notifications, anilist.entries());
        const availability = yield* Effect.promise(() => findEpisodeSources(engine, queries));
        if (availability instanceof ElysiaStatus) {
          return availability;
        }
        const sources = new Map<string, EpisodeSource[]>();
        for (const item of availability) {
          if (item instanceof ElysiaStatus) {
            return item;
          }
          sources.set(item.key, item.sources);
        }
        return {
          ...inbox,
          notifications: inbox.notifications.map((notification) => ({
            ...notification,
            sources: sources.get(String(notification.id)) ?? [],
          })),
        };
      }),
    );
  });

  function notificationStatus() {
    return {
      hasUpdates:
        key === anilist.cacheKey() &&
        plugins.plugin("anilist").enabled &&
        Boolean(plugins.plugin("anilist").apiKey) &&
        hasUpdates,
      revision,
    };
  }

  const publish = Effect.fn("AniListNotifications.publish")(function* () {
    if (!(sync && dirty)) {
      return;
    }
    const published = revision;
    const runtime = sync;
    yield* Effect.promise(async () => {
      await invalidateSync(runtime, "/api/anilist/notifications/status");
      await invalidateSync(runtime, { path: "/anilist/notifications", type: "page" });
    }).pipe(Effect.uninterruptible);
    if (revision === published) {
      dirty = false;
    }
  });

  const poll = Effect.fn("AniListNotifications.poll")(function* (polledKey: string) {
    const polledReadRevision = readRevision;
    yield* publish();
    const result = yield* anilist.authenticatedRequest((token, request) =>
      read({ category: "all", page: 1 }, false, token, request).pipe(
        Effect.tapError((error) =>
          Effect.sync(() => {
            if (
              polledKey === anilist.cacheKey() &&
              error._tag === "AniListUnavailable" &&
              error.retryAfter
            ) {
              nextCheckAt = Math.max(nextCheckAt, Date.now() + error.retryAfter);
            }
          }),
        ),
      ),
    );
    if (
      polledKey !== anilist.cacheKey() ||
      polledReadRevision !== readRevision ||
      anilist.closed() ||
      !plugins.plugin("anilist").enabled
    ) {
      return result instanceof ElysiaStatus ? result : notificationStatus();
    }
    if (result instanceof ElysiaStatus) {
      backoff = Math.min(Math.max(120_000, backoff * 2), 15 * 60_000);
      nextCheckAt = Math.max(nextCheckAt, Date.now() + backoff);
      const { emit, log } = operationLog();
      log.set({ component: "anilist", operation: "poll-notifications" });
      log.set({ upstreamError: result.response.detail });
      log.setLevel("warn");
      emit();
      return result;
    }
    checkedAt = Date.now();
    nextCheckAt = checkedAt + 60_000;
    backoff = 0;
    const polledSignature = JSON.stringify([result.notifications, result.unreadCount]);
    if (polledSignature !== signature) {
      const incoming = result.notifications.some((item) => !ids.has(item.id));
      hasUpdates = result.unreadCount > 0 && (hasUpdates || (signature !== null && incoming));
      ids = new Set(result.notifications.map((item) => item.id));
      signature = polledSignature;
      revision += 1;
      dirty = true;
    }
    yield* publish();
    return notificationStatus();
  });

  const checkNotifications = Effect.fn("AniListNotifications.checkNotifications")(function* (
    force = false,
  ) {
    const current = anilist.cacheKey();
    if (key !== current || !plugins.plugin("anilist").enabled) {
      const changed = signature !== null || hasUpdates;
      key = current;
      signature = null;
      readRevision += 1;
      ids.clear();
      hasUpdates = false;
      checkedAt = 0;
      nextCheckAt = 0;
      backoff = 0;
      if (changed) {
        revision += 1;
        dirty = true;
      }
    }
    if (
      anilist.closed() ||
      !plugins.plugin("anilist").enabled ||
      !plugins.plugin("anilist").apiKey
    ) {
      yield* publish();
      return notificationStatus();
    }
    if (flight?.key === current) {
      return yield* flight.operation;
    }
    const now = Date.now();
    if (now < nextCheckAt && (!force || backoff || now - checkedAt < 5000)) {
      yield* publish();
      return notificationStatus();
    }
    const operation = yield* Effect.cached(
      poll(current).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (flight?.operation === operation) {
              flight = null;
            }
          }),
        ),
      ),
    );
    flight = { key: current, operation };
    return yield* operation;
  });

  const startNotifications = Effect.fn("AniListNotifications.startNotifications")(function* (
    runtime: SyncRuntimeOptions,
  ) {
    if (started || anilist.closed()) {
      return;
    }
    started = true;
    sync = runtime;
    const check = checkNotifications().pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          if (!Cause.hasInterruptsOnly(cause)) {
            const log = createLogger({
              component: "anilist",
              error: Cause.squash(cause),
              operation: "poll-notifications",
            });
            log.setLevel("error");
            log.emit();
            backoff = Math.min(Math.max(120_000, backoff * 2), 15 * 60_000);
            nextCheckAt = Date.now() + backoff;
          }
        }),
      ),
    );
    timer = yield* Effect.forkIn(
      Effect.forever(
        Effect.gen(function* () {
          yield* check;
          const remaining = nextCheckAt - Date.now();
          yield* Effect.sleep(remaining > 0 ? Math.max(1000, Math.min(60_000, remaining)) : 60_000);
        }),
      ),
      scope,
    );
  });

  // Polling stops before the AniList requests it may be waiting on are aborted.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      if (timer) {
        yield* Fiber.interrupt(timer);
        timer = null;
      }
      yield* anilist.close();
      if (flight) {
        yield* Effect.exit(flight.operation);
      }
    }),
  );

  return { checkNotifications, notifications, notificationStatus, startNotifications };
});

export class AniListNotifications extends Context.Service<
  AniListNotifications,
  Effect.Success<typeof make>
>()("tofu/anilist-notifications") {}
export const aniListNotificationsLayer = Layer.effect(AniListNotifications, make);

export type AniListInbox = Extract<
  Effect.Success<ReturnType<AniListNotifications["Service"]["notifications"]>>,
  { notifications: unknown[] }
>;
