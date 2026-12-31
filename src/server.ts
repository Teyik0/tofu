import { pathToFileURL } from "node:url";

import { furin } from "@teyik0/furin";
import { desktopApp, getApplicationRuntime } from "@teyik0/furin-electrobun/server";
import { invalidateSync } from "@teyik0/furin/sync";
import { Cause, Context, Effect, Result } from "effect";
import { Elysia, ElysiaStatus } from "elysia";
import { createLogger, initLogger, toLoggerConfig, toMiddlewareOptions } from "evlog";

import { config } from "../evlog.config";
import { apiPlugin } from "./api";
import { instance } from "./api/lib/instance";
import { services, servicesRuntime } from "./api/lib/services-runtime";
import { Access } from "./api/modules/access/services/access";
import { AniList } from "./api/modules/anilist/service";
import { AniListNotifications } from "./api/modules/anilist/services/notifications";
import { ReleaseAutomation } from "./api/modules/automation/services/release-automation";
import { StateJournals } from "./api/modules/dashboard/service";
import { Openings } from "./api/modules/desktop/service";
import { mcpPlugin } from "./api/modules/mcp";
import { QbittorrentImport } from "./api/modules/qbittorrent-import/service";
import { Telemetry } from "./api/modules/telemetry/service";
import { TorrentClient } from "./api/modules/torrents/service";
import { TorrentCompletions } from "./api/modules/torrents/services/completions";
import { TorrentFolders } from "./api/modules/torrents/services/folders";
import { transmissionRpcPlugin } from "./api/modules/transmission-rpc";
import { Updates } from "./api/modules/updates/service";
import { sync } from "./sync";

initLogger(toLoggerConfig(config));

function notify(
  desktop: Extract<ReturnType<typeof getApplicationRuntime>, { kind: "desktop" }>["desktop"],
  component: string,
  message: { body: string; title: string },
) {
  // Notifications run outside HTTP; a closed native shell must not reject unobserved.
  Effect.runFork(
    Effect.tryPromise(() => desktop.native.notify(message.title, message.body)).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          const log = createLogger({
            component,
            dataDir: instance.dataDir,
            error,
            operation: "notify",
          });
          log.setLevel("warn");
          log.emit();
        }),
      ),
    ),
  );
}

const app = new Elysia({ name: "tofu", normalize: false, allowUnsafeValidationDetails: true })
  .use(apiPlugin)
  .use(
    desktopApp(({ access, anilist, remoteServers, torrents }) => ({
      admission: access.admit.bind(access),
      background: () => torrents.settings().runInBackground === true,
      // Magnet links, .torrent files and tofu:// links; Furin delivers them after startup.
      async onOpen(event) {
        const runtime = getApplicationRuntime(app);
        if (runtime.kind !== "desktop") {
          return;
        }
        const { desktop, identity } = runtime;
        const url = event.type === "url" ? event.url : pathToFileURL(event.path).href;
        const handled = await Effect.runPromise(
          Effect.result(
            Effect.tryPromise({
              catch: (error) => error,
              try: async () => {
                const linked = await Effect.runPromise(remoteServers.open(url, desktop));
                let failed: unknown = linked;
                if (linked === false) {
                  if (["tofu:", "tofu-dev:"].includes(new URL(url).protocol)) {
                    await desktop.open();
                    failed = await Effect.runPromise(anilist.receiveAuthorizationUrl(url));
                  } else {
                    failed = await Effect.runPromise(Context.get(services, Openings).stage(url));
                    await desktop.open();
                  }
                }
                if (failed instanceof ElysiaStatus) {
                  await desktop.native.showMessageBox({
                    detail: failed.response.detail,
                    message: "Unable to open link",
                    title: identity.name,
                    type: "error",
                  });
                }
              },
            }),
          ),
        );
        if (Result.isFailure(handled)) {
          const error = handled.failure;
          await desktop.native.showMessageBox({
            detail: error instanceof Error ? error.message : "Unexpected error",
            message: "Unable to open link",
            title: instance.name,
            type: "error",
          });
        }
      },
      window: {
        frame: { height: 940, width: 1400 },
        renderer: "native",
        title: instance.name,
      },
    })),
  )
  .use(mcpPlugin)
  .use(transmissionRpcPlugin)
  // Background services start once the application listens and stop with it.
  .onStart(() => Effect.runPromise(Context.get(services, StateJournals).startWorkspace(sync)))
  .onStart(() => Effect.runPromise(Context.get(services, StateJournals).startRemote(sync)))
  .onStart(() =>
    Effect.runPromise(Context.get(services, AniListNotifications).startNotifications(sync)),
  )
  .onStart(() => Effect.runPromise(Context.get(services, Telemetry).start()))
  // The first sync reaches the network, so schedulers start in the background.
  .onStart(() => {
    for (const [component, start] of [
      ["anilist", Context.get(services, AniList).start()],
      ["automation", Context.get(services, ReleaseAutomation).start()],
    ] as const) {
      Effect.runFork(
        start.pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              if (Cause.hasInterruptsOnly(cause)) {
                return;
              }
              const log = createLogger({
                component,
                dataDir: instance.dataDir,
                error: Cause.squash(cause),
                operation: "start",
              });
              log.setLevel("error");
              log.emit();
            }),
          ),
        ),
      );
    }
  })
  .onStart(() => {
    const runtime = getApplicationRuntime(app);
    if (runtime.kind !== "desktop") {
      return;
    }
    Context.get(services, TorrentFolders).events.on("added", ({ destination, name }) => {
      notify(runtime.desktop, "torrent-folders", {
        body: `${name} was added to ${destination}`,
        title: "Torrent added",
      });
    });
    Context.get(services, TorrentCompletions).events.on("completed", ({ name }) => {
      if (Context.get(services, TorrentClient).settings().notifyOnCompletion) {
        notify(runtime.desktop, "torrent-completion", { body: name, title: "Download complete" });
      }
    });
  })
  .onStart(() => {
    const runtime = getApplicationRuntime(app);
    Context.get(services, TorrentClient).startRemovalNotices((removals) => {
      Effect.runFork(
        Effect.ignore(Effect.tryPromise(() => invalidateSync(sync, "/api/seeding/removals"))),
      );
      const [first] = removals;
      if (first && runtime.kind === "desktop") {
        notify(runtime.desktop, "seeding-limits", {
          body:
            removals.length === 1
              ? `${first.name} · files kept in ${first.folder}`
              : `${removals.length} torrents · files kept. See Settings → Downloads.`,
          title: "Removed from the list by a seeding limit",
        });
      }
    });
  })
  .onStart(() => {
    Context.get(services, TorrentCompletions).events.on("webhook", () => {
      Effect.runFork(
        Effect.ignore(Effect.tryPromise(() => invalidateSync(sync, "/api/completion-webhook"))),
      );
    });
  })
  .onStart(() => {
    Context.get(services, QbittorrentImport).events.on("changed", () => {
      Effect.runFork(
        Effect.ignore(Effect.tryPromise(() => invalidateSync(sync, "/api/imports/qbittorrent"))),
      );
    });
  })
  .onStart(() => Context.get(services, TorrentCompletions).start())
  // Installed builds update in place through Electrobun instead of downloading the installer.
  .onStart(async () => {
    const runtime = getApplicationRuntime(app);
    if (runtime.kind !== "desktop" || instance.profile !== "release") {
      return;
    }
    const updates = Context.get(services, Updates);
    updates.attachNative(runtime.desktop, (latest) => {
      notify(runtime.desktop, "updates", {
        body: `Open ${instance.name} to install the update.`,
        title: `Tofu ${latest} is available`,
      });
    });
    await Effect.runPromise(updates.start(sync));
  })
  .onStart(async () => {
    if (instance.container) {
      Context.get(services, Access).invitations.inviteOwner({ starting: true });
      await Effect.runPromise(Context.get(services, Updates).start(sync));
    }
  })
  .onStop(() => {
    Context.get(services, TorrentFolders).events.removeAllListeners("added");
    Context.get(services, TorrentCompletions).events.removeAllListeners("completed");
  })
  .onStop(() => servicesRuntime.dispose())
  .guard({ noFrame: true, noStore: true })
  .use(
    await furin({
      logger: {
        ...toMiddlewareOptions(config),
        exclude: ["/api/**"],
        include: ["/**"],
      },
      pagesDir: "./src/pages",
      style: "tanstack",
      sync,
    }),
  );

export default app;

if (import.meta.main) {
  app.listen({ port: instance.port });

  const shutdown = async () => {
    await app.stop(true);
    process.exit(process.exitCode ?? 0);
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
