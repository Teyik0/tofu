import { eq } from "drizzle-orm";
import { Context, DateTime, Effect, Layer, Schedule } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { version } from "../../../../package.json";
import { torrentConfig } from "../../../db/schema";
import { Database } from "../../lib/db";
import { errorCounts } from "../../lib/error-counts";
import { instance } from "../../lib/instance";
import { logOperation } from "../../lib/logger.plugin";
import { providers } from "../../lib/providers";

export class Telemetry extends Context.Service<Telemetry, Effect.Success<typeof make>>()(
  "tofu/telemetry",
) {}

const publicWriteOnlyProjectKey = "phc_TaTmAlvcXwql83FRBfwZfRbAQF3zFWpDu022GZyC6Yo";

interface TelemetryState {
  consent: boolean | null;
  installationId: string | null;
  reportedOn: string | null;
  unreportedErrors: Record<string, number>;
}

const make = Effect.gen(function* () {
  const db = yield* Database;
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;

  const stored = db.select().from(torrentConfig).where(eq(torrentConfig.key, "telemetry")).get();
  const state: TelemetryState = stored
    ? JSON.parse(stored.value)
    : { consent: null, installationId: null, reportedOn: null, unreportedErrors: {} };

  function save() {
    const value = JSON.stringify(state);
    db.insert(torrentConfig)
      .values({ key: "telemetry", value })
      .onConflictDoUpdate({ set: { value }, target: torrentConfig.key })
      .run();
  }

  function collectErrors() {
    if (state.consent && errorCounts.size > 0) {
      for (const [signature, count] of errorCounts) {
        state.unreportedErrors[signature] = (state.unreportedErrors[signature] ?? 0) + count;
      }
      save();
    }
    errorCounts.clear();
  }

  function snapshot() {
    collectErrors();
    return {
      consent: state.consent,
      nextReport: {
        arch: process.arch,
        desktop: instance.desktop,
        errors: { ...state.unreportedErrors },
        platform: process.platform,
        version,
      },
    };
  }

  const reportOncePerDay = Effect.fn("Telemetry.reportOncePerDay")(function* () {
    const { nextReport } = snapshot();
    const today = DateTime.formatIsoDateUtc(yield* DateTime.now);
    const { installationId } = state;
    if (!installationId || state.reportedOn === today) {
      return;
    }
    yield* http
      .execute(
        HttpClientRequest.post(`${providers.postHog}/i/v0/e/`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            api_key: publicWriteOnlyProjectKey,
            distinct_id: installationId,
            event: "daily_report",
            properties: { ...nextReport, $geoip_disable: true, $process_person_profile: false },
          }),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.scoped,
        Effect.timeout("10 seconds"),
      );
    if (state.installationId !== installationId) {
      return;
    }
    for (const [signature, count] of Object.entries(nextReport.errors)) {
      const remaining = (state.unreportedErrors[signature] ?? 0) - count;
      if (remaining > 0) {
        state.unreportedErrors[signature] = remaining;
      } else {
        delete state.unreportedErrors[signature];
      }
    }
    state.reportedOn = today;
    save();
  });

  yield* Effect.addFinalizer(() => Effect.sync(collectErrors));

  return {
    setConsent(consent: boolean) {
      if (state.consent !== consent) {
        errorCounts.clear();
        Object.assign(state, {
          consent,
          installationId: consent ? crypto.randomUUID() : null,
          reportedOn: null,
          unreportedErrors: {},
        });
        save();
      }
      return snapshot();
    },
    snapshot,
    start: Effect.fn("Telemetry.start")(function* () {
      if (instance.profile !== "release") {
        return;
      }
      yield* reportOncePerDay().pipe(
        Effect.catch((error) =>
          Effect.sync(() =>
            logOperation("warn", { component: "telemetry", error, operation: "report" }),
          ),
        ),
        Effect.repeat(Schedule.spaced("1 hour")),
        Effect.forkIn(scope),
      );
    }),
  };
});

export const telemetryLayer = Layer.effect(Telemetry, make);
