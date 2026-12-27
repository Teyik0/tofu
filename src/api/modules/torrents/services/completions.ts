import { EventEmitter } from "node:events";

import { eq } from "drizzle-orm";
import { Context, Effect, Layer, Result, Schedule, Schema, Semaphore } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { problem } from "elysia";

import { torrentConfig } from "../../../../db/schema";
import { Database } from "../../../lib/db";
import { logOperation } from "../../../lib/logger.plugin";
import type { TorrentCompletion } from "../helpers/types";
import { TorrentClient } from "../service";

export class TorrentCompletions extends Context.Service<
  TorrentCompletions,
  Effect.Success<typeof make>
>()("tofu/torrent-completions") {}

const configKey = "completion-webhook";

class WebhookFailure extends Schema.TaggedError<WebhookFailure>()("WebhookFailure", {
  message: Schema.String,
  retryable: Schema.Boolean,
}) {}

const make = Effect.gen(function* () {
  const db = yield* Database;
  const engine = yield* TorrentClient;
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const slots = yield* Semaphore.make(4);
  const events = new EventEmitter<{ completed: [TorrentCompletion]; webhook: [] }>();

  const stored = db.select().from(torrentConfig).where(eq(torrentConfig.key, configKey)).get();
  const webhook: { url: string | null } = stored ? JSON.parse(stored.value) : { url: null };
  const status: { lastDelivery: { at: number; error: string | null } | null } = {
    lastDelivery: null,
  };

  function snapshot() {
    return { lastDelivery: status.lastDelivery, url: webhook.url };
  }

  function configure(url: string | null) {
    const value = JSON.stringify({ url });
    db.insert(torrentConfig)
      .values({ key: configKey, value })
      .onConflictDoUpdate({ set: { value }, target: torrentConfig.key })
      .run();
    if (webhook.url !== url) {
      status.lastDelivery = null;
    }
    webhook.url = url;
    events.emit("webhook");
    return snapshot();
  }

  const post = Effect.fn("TorrentCompletions.post")(function* (url: string, body: object) {
    const response = yield* http
      .execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body)))
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.scoped,
        Effect.timeout("10 seconds"),
        Effect.mapError(
          () =>
            new WebhookFailure({ message: "The webhook could not be reached", retryable: true }),
        ),
      );
    if (response.status < 200 || response.status >= 300) {
      return yield* new WebhookFailure({
        message: `The webhook answered HTTP ${response.status}`,
        retryable: response.status === 408 || response.status === 429 || response.status >= 500,
      });
    }
  });

  function record(url: string, error: string | null) {
    if (webhook.url === url) {
      status.lastDelivery = { at: Date.now(), error };
      events.emit("webhook");
    }
  }

  const deliver = Effect.fn("TorrentCompletions.deliver")(function* (
    url: string,
    torrent: TorrentCompletion,
  ) {
    const body = { event: "torrent.completed", id: crypto.randomUUID(), torrent };
    const delivered = yield* post(url, body).pipe(
      Effect.retry({
        schedule: Schedule.exponential("1 second", 5),
        times: 3,
        while: (failure) => failure.retryable && webhook.url === url,
      }),
      Effect.result,
    );
    const error = Result.isFailure(delivered) ? delivered.failure.message : null;
    record(url, error);
    if (error) {
      logOperation("warn", {
        component: "completion-webhook",
        context: { torrentId: torrent.infoHash },
        error,
        operation: "deliver",
      });
    }
  }, slots.withPermits(1));

  const test = Effect.fn("TorrentCompletions.test")(function* () {
    const { url } = webhook;
    if (!url) {
      return problem(409, { detail: "Save a webhook address before testing it" });
    }
    const delivered = yield* Effect.result(
      post(url, { event: "test", id: crypto.randomUUID(), torrent: null }),
    );
    if (Result.isFailure(delivered)) {
      record(url, delivered.failure.message);
      return problem(502, { detail: delivered.failure.message });
    }
    record(url, null);
    return snapshot();
  });

  function start() {
    engine.startCompletions((completion) => {
      events.emit("completed", completion);
      if (webhook.url) {
        runFork(Effect.forkIn(deliver(webhook.url, completion), scope));
      }
    });
  }

  return { configure, events, snapshot, start, test };
});

export const torrentCompletionsLayer = Layer.effect(TorrentCompletions, make);
