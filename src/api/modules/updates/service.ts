import { chmod, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";

import type { DesktopContext } from "@teyik0/furin-electrobun/host";
import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Result,
  Schedule,
  Schema,
  Scope,
  ScopedRef,
  Stream,
} from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import type { Updater } from "electrobun/main";
import { problem } from "elysia";
import { createLogger } from "evlog";

import { version } from "../../../../package.json";
import { desktopTarget, installerName } from "../../../lib/platform";
import { instance } from "../../lib/instance";
import { providers } from "../../lib/providers";

const repository = "Teyik0/Tofu";
const versionPrefix = /^v/u;

const decodeRelease = Schema.decodeUnknownEffect(
  Schema.Struct({
    assets: Schema.Array(Schema.Unknown),
    draft: Schema.Boolean,
    prerelease: Schema.Boolean,
    tag_name: Schema.String,
  }),
);
const decodeReleaseAssets = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({ id: Schema.Int.check(Schema.isGreaterThan(0)), name: Schema.String }),
  ),
);
const decodeVersion = Schema.decodeUnknownEffect(
  Schema.String.check(Schema.isPattern(/^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)),
);
const decodeState = Schema.decodeUnknownEffect(
  Schema.Struct({ notifiedVersion: Schema.NullOr(Schema.String).pipe(Schema.mutableKey) }),
);

class UpdateError extends Schema.TaggedError<UpdateError>()("UpdateError", {
  cause: Schema.optional(Schema.Defect()),
  message: Schema.String,
}) {}

const versionParts = Effect.fn("Updates.versionParts")(function* (currentVersion: string) {
  const validated = yield* decodeVersion(currentVersion).pipe(
    Effect.mapError(
      (cause) =>
        new UpdateError({ cause, message: "Invalid release version (expected format: v1.2.3)" }),
    ),
  );
  return validated.replace(versionPrefix, "").split(".").map(Number);
});

function newer(left: readonly number[], right: readonly number[]) {
  for (const index of [0, 1, 2]) {
    if (left[index] !== right[index]) {
      return (left[index] as number) > (right[index] as number);
    }
  }
  return false;
}

function report(operation: string) {
  return (cause: Cause.Cause<unknown>) =>
    Effect.sync(() => {
      if (Cause.hasInterruptsOnly(cause)) {
        return;
      }
      const log = createLogger({ component: "updates", error: Cause.squash(cause), operation });
      log.setLevel("error");
      log.emit();
    });
}

const make = Effect.gen(function* () {
  yield* Effect.tryPromise(() => mkdir(instance.dataDir, { recursive: true }));
  const path = join(instance.dataDir, "release-access.json");
  const file = Bun.file(path);
  const state = (yield* Effect.promise(() => file.exists()))
    ? yield* Effect.tryPromise(() => file.json()).pipe(
        Effect.flatMap(decodeState),
        Effect.catchTag("SchemaError", () => Effect.succeed({ notifiedVersion: null })),
      )
    : { notifiedVersion: null };
  if (state.notifiedVersion !== null) {
    yield* Effect.tryPromise(() => chmod(path, 0o600));
  }

  const scope = yield* Effect.scope;
  const httpScope = yield* Scope.fork(scope);
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);

  let native: typeof Updater | undefined;
  let installUpdate: DesktopContext["updates"]["install"] | undefined;
  let notify: (version: string) => void = () => undefined;
  let closed = false;
  let asset: { id: number; name: string } | null = null;
  let pending: Effect.Effect<UpdateState> | null = null;
  let timer: Fiber.Fiber<void> | null = null;
  let preparation: Effect.Effect<void> | null = null;
  let restart: Fiber.Fiber<void> | null = null;
  const current: UpdateState = {
    automatic: false,
    checkedAt: null,
    currentVersion: version,
    downloadName: null,
    error: null,
    latestVersion: null,
    progress: null,
    releaseUrl: null,
    status: "idle",
  };
  const snapshot = (): UpdateState => ({ ...current });

  const nativeSubscription = yield* ScopedRef.make<void>(() => undefined);

  const announce = Effect.fn("Updates.announce")(function* (latest: string) {
    if (state.notifiedVersion === latest) {
      return;
    }
    notify(latest);
    state.notifiedVersion = latest;
    const temporary = `${path}.tmp`;
    yield* Effect.tryPromise(() => Bun.write(temporary, JSON.stringify(state), { mode: 0o600 }));
    yield* Effect.tryPromise(() => chmod(temporary, 0o600));
    yield* Effect.tryPromise(() => rename(temporary, path));
  });

  const github = Effect.fn("Updates.github")(function* (route: string, accept: string) {
    return yield* http
      .get(`${providers.gitHub}/repos/${repository}${route}`, {
        headers: { accept, "user-agent": `Tofu/${version}`, "X-GitHub-Api-Version": "2022-11-28" },
      })
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout("30 seconds"),
      );
  });

  const readNativeLatest = Effect.fn("Updates.readNativeLatest")(function* (
    updater: typeof Updater,
  ) {
    // Electrobun checks the public manifest without using GitHub's REST API quota.
    const info = yield* Effect.tryPromise({
      catch: (cause) => new UpdateError({ cause, message: "Unable to verify" }),
      try: () => updater.checkForUpdate(),
    });
    if (closed) {
      return snapshot();
    }
    current.checkedAt = yield* Clock.currentTimeMillis;
    if (info.error) {
      current.status = "error";
      current.error = info.error;
      return snapshot();
    }
    const latest = info.version || version;
    const available =
      info.updateAvailable && newer(yield* versionParts(latest), yield* versionParts(version));
    const target = desktopTarget(process.platform, process.arch);
    Object.assign(current, {
      downloadName: available && target ? installerName(latest, target) : null,
      latestVersion: latest,
      releaseUrl: `https://github.com/${repository}/releases/tag/v${latest}`,
      status: "current",
    });
    if (available) {
      current.status = info.updateReady ? "ready" : "available";
      yield* announce(latest);
    }
    return snapshot();
  });

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Preserve the existing ordered validation and lifecycle decisions in this operation.
  const githubCheck = Effect.gen(function* () {
    const requestScope = yield* Effect.acquireRelease(Scope.fork(httpScope), (owned, exit) =>
      Scope.close(owned, exit),
    );
    const response = yield* github("/releases/latest", "application/vnd.github+json").pipe(
      Scope.provide(requestScope),
    );
    if (closed) {
      return snapshot();
    }
    current.checkedAt = yield* Clock.currentTimeMillis;
    if ([401, 403].includes(response.status)) {
      return yield* new UpdateError({
        message: `GitHub rejected the update check (HTTP ${response.status})`,
      });
    }
    if (response.status === 404) {
      current.status = "no-release";
      return snapshot();
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new UpdateError({ message: `GitHub is unavailable (HTTP ${response.status})` });
    }
    const latest = yield* decodeRelease(yield* response.json).pipe(
      Effect.mapError((cause) => new UpdateError({ cause, message: "Invalid GitHub response" })),
    );
    const assets = yield* decodeReleaseAssets(latest.assets).pipe(
      Effect.mapError((cause) => new UpdateError({ cause, message: "Invalid installer list" })),
    );
    if (closed) {
      return snapshot();
    }
    if (latest.draft || latest.prerelease) {
      return yield* new UpdateError({ message: "No stable release available" });
    }
    const latestVersion = latest.tag_name.replace(versionPrefix, "");
    const candidate = yield* versionParts(latestVersion);
    const installed = yield* versionParts(version);
    current.latestVersion = latestVersion;
    current.releaseUrl = `https://github.com/${repository}/releases/tag/v${latestVersion}`;
    if (!newer(candidate, installed)) {
      current.status = "current";
      return snapshot();
    }
    const target = desktopTarget(process.platform, process.arch);
    const name = target ? installerName(latestVersion, target) : null;
    asset = assets.find((item) => item.name === name) ?? null;
    if (!asset) {
      return yield* new UpdateError({
        message: "No installer compatible with this machine in the release",
      });
    }
    current.downloadName = asset.name;
    current.status = "available";
    yield* announce(latestVersion);
    return snapshot();
  }).pipe(Effect.timeout("30 seconds"), Effect.scoped);

  const readLatest = Effect.fn("Updates.readLatest")(function* () {
    if (closed) {
      return snapshot();
    }
    asset = null;
    Object.assign(current, {
      downloadName: null,
      error: null,
      latestVersion: null,
      releaseUrl: null,
      status: "checking",
    });
    const checked = yield* Effect.result(native ? readNativeLatest(native) : githubCheck);
    if (Result.isFailure(checked) && !closed) {
      current.status = "error";
      current.error = checked.failure.message;
    }
    return snapshot();
  });

  const check = Effect.fn("Updates.check")(function* () {
    if (closed) {
      return problem(409, { detail: "The update service is shutting down" });
    }
    if (["downloading", "ready", "restarting"].includes(current.status)) {
      return snapshot();
    }
    if (pending) {
      return yield* pending;
    }
    const shared = yield* Effect.cached(
      readLatest().pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (pending === shared) {
              pending = null;
            }
          }),
        ),
      ),
    );
    // cached is synchronous: publish the shared operation before its first I/O.
    pending = shared;
    return yield* shared;
  });

  const close = Effect.fn("Updates.close")(function* () {
    closed = true;
    yield* Scope.close(httpScope, Exit.void);
    if (restart) {
      yield* Fiber.interrupt(restart);
      restart = null;
    }
    yield* ScopedRef.set(nativeSubscription, Effect.void);
    if (timer) {
      yield* Fiber.interrupt(timer);
      timer = null;
    }
    // Installation initiates shutdown itself; it cannot belong to this drain.
    const settled = yield* Effect.all(
      [Effect.exit(pending ?? Effect.void), Effect.exit(preparation ?? Effect.void)],
      { concurrency: "unbounded" },
    );
    const failures = settled.flatMap((exit) =>
      Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
        ? [Cause.squash(exit.cause)]
        : [],
    );
    if (failures.length) {
      return yield* Effect.die(
        new AggregateError(failures, "Unable to finish pending update operations"),
      );
    }
  });
  yield* Effect.addFinalizer(() => close());

  return {
    attachNative: Effect.fn("Updates.attachNative")(function* (
      updater: typeof Updater,
      install: DesktopContext["updates"]["install"],
      onAvailable: (version: string) => void,
    ) {
      if (closed) {
        return;
      }
      if (native !== updater) {
        yield* ScopedRef.set(
          nativeSubscription,
          Effect.acquireRelease(
            Effect.try({
              catch: (cause) =>
                new UpdateError({ cause, message: "Unable to observe native updates" }),
              try: () =>
                updater.onStatusChange((entry) => {
                  if (closed) {
                    return;
                  }
                  if (entry.status === "download-progress" && current.status === "downloading") {
                    current.progress = entry.details?.progress ?? null;
                  }
                  if (entry.status === "error") {
                    current.error = entry.details?.errorMessage ?? entry.message;
                  }
                }),
            }),
            () => Effect.sync(() => updater.onStatusChange(null)),
          ),
        );
        native = updater;
      }
      installUpdate = install;
      notify = onAvailable;
      current.automatic = true;
    }, Effect.uninterruptible),
    check,
    close,
    download: Effect.fn("Updates.download")(function* () {
      if (closed) {
        return problem(409, { detail: "The update service is shutting down" });
      }
      if (!(asset && current.status === "available")) {
        return problem(409, { detail: "Check for updates before downloading the installer" });
      }
      const { id, name } = asset;
      const requestScope = yield* Scope.fork(httpScope);
      let handedOff = false;
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Keep ordered HTTP validation and stream ownership together.
      return yield* Effect.gen(function* () {
        let deadline = (yield* Clock.currentTimeMillis) + 30_000;
        const requested = yield* Effect.result(
          github(`/releases/assets/${id}`, "application/octet-stream").pipe(
            Scope.provide(requestScope),
          ),
        );
        if (Result.isFailure(requested)) {
          return problem(502, { detail: "GitHub could not be reached for this download" });
        }
        let response = requested.success;
        if ([401, 403, 404].includes(response.status)) {
          asset = null;
          current.downloadName = null;
          current.status = "error";
          current.error = "This release is no longer downloadable. Check for updates again.";
          return problem(502, { detail: current.error });
        }
        if (response.status === 302) {
          const { location } = response.headers;
          const target = location ? URL.parse(location) : null;
          if (!(target && providers.gitHubAssetOrigins.includes(target.origin))) {
            return problem(502, { detail: "GitHub returned an invalid download URL" });
          }
          // The signed asset URL needs no GitHub credential; never forward stale headers there.
          deadline = (yield* Clock.currentTimeMillis) + 120_000;
          const downloaded = yield* Effect.result(
            http
              .get(target)
              .pipe(
                Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
                Scope.provide(requestScope),
                Effect.timeout("2 minutes"),
              ),
          );
          if (Result.isFailure(downloaded)) {
            return problem(502, { detail: "The installer download could not be reached" });
          }
          response = downloaded.success;
        }
        if (response.status < 200 || response.status >= 300) {
          return problem(502, { detail: `Download unavailable (HTTP ${response.status})` });
        }
        const remaining = Math.max(0, deadline - (yield* Clock.currentTimeMillis));
        const body = Stream.toReadableStream(
          response.stream.pipe(
            Stream.interruptWhen(
              Effect.sleep(remaining).pipe(Effect.andThen(Effect.fail(new Cause.TimeoutError()))),
            ),
            Stream.ensuring(Scope.close(requestScope, Exit.void)),
          ),
        );
        handedOff = true;
        return new Response(body, {
          headers: {
            "cache-control": "no-store",
            "content-disposition": `attachment; filename="${name}"`,
            "content-type": "application/octet-stream",
          },
        });
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => (handedOff ? Effect.void : Scope.close(requestScope, Exit.void))),
        ),
      );
    }),
    install: Effect.fn("Updates.install")(function* () {
      if (closed) {
        return problem(409, { detail: "The update service is shutting down" });
      }
      const updater = native;
      const install = installUpdate;
      if (!(updater && install) || preparation || current.status !== "ready") {
        return problem(409, { detail: "Download an update before restarting" });
      }
      current.status = "restarting";
      current.error = null;
      const installation = Effect.gen(function* () {
        const installed = yield* Effect.result(
          Effect.tryPromise({
            catch: (cause) =>
              new UpdateError({
                cause,
                message: cause instanceof Error ? cause.message : "Unable to install update",
              }),
            try: () => install(),
          }),
        );
        if (Result.isFailure(installed) && !closed) {
          current.status = updater.updateInfo().updateReady ? "ready" : "available";
          current.error = installed.failure.message;
        }
      }).pipe(Effect.tapCause(report("install")));
      // Let the HTTP response and its synchronized state reach the WebView first.
      restart = yield* Effect.forkIn(
        Effect.gen(function* () {
          yield* Effect.sleep("250 millis");
          restart = null;
          if (closed) {
            return;
          }
          // Installation closes the host scope itself; it must not wait for its own fiber.
          yield* Effect.forkDetach(installation);
        }),
        scope,
      );
      return snapshot();
    }),
    prepare: Effect.fn("Updates.prepare")(function* () {
      if (closed) {
        return problem(409, { detail: "The update service is shutting down" });
      }
      const updater = native;
      if (!updater) {
        return problem(409, { detail: "In-app updates require the installed desktop app" });
      }
      if (current.status === "downloading" || current.status === "ready") {
        return snapshot();
      }
      if (pending || current.status !== "available") {
        return problem(409, { detail: "Check for updates before downloading an update" });
      }
      Object.assign(current, { error: null, progress: null, status: "downloading" });
      const prepared = yield* Effect.cached(
        Effect.gen(function* () {
          const downloaded = yield* Effect.result(
            // The native SDK cannot cancel this download. Drain it before releasing the host.
            Effect.tryPromise({
              catch: (cause) => new UpdateError({ cause, message: "Unable to prepare update" }),
              try: () => updater.downloadUpdate(),
            }).pipe(Effect.map(() => updater.updateInfo())),
          );
          if (closed) {
            return;
          }
          if (Result.isFailure(downloaded)) {
            current.status = "available";
            current.error = downloaded.failure.message;
            return;
          }
          const info = downloaded.success;
          if (info.error || !info.updateReady || info.version !== current.latestVersion) {
            current.status = "available";
            current.error = info.error || "The update could not be prepared";
          } else {
            current.status = "ready";
          }
        }).pipe(
          Effect.uninterruptible,
          Effect.ensuring(
            Effect.sync(() => {
              current.progress = null;
              if (preparation === prepared) {
                preparation = null;
              }
            }),
          ),
          Effect.tapCause(report("prepare")),
        ),
      );
      preparation = prepared;
      yield* Effect.forkIn(prepared, scope);
      return snapshot();
    }),
    snapshot,
    start: Effect.fn("Updates.start")(function* () {
      if (closed || timer) {
        return;
      }
      timer = yield* Effect.forkIn(
        check().pipe(
          Effect.asVoid,
          Effect.repeat(Schedule.spaced("6 hours")),
          Effect.asVoid,
          Effect.tapCause(report("check")),
        ),
        scope,
      );
    }),
  };
});

export class Updates extends Context.Service<Updates, Effect.Success<typeof make>>()(
  "tofu/updates",
) {}
export const updatesLayer = Layer.effect(Updates, make);

export interface UpdateState {
  automatic: boolean;
  checkedAt: number | null;
  currentVersion: string;
  downloadName: string | null;
  error: string | null;
  latestVersion: string | null;
  progress: number | null;
  releaseUrl: string | null;
  status:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "ready"
    | "restarting"
    | "current"
    | "no-release"
    | "error";
}
