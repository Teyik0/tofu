import { on } from "node:events";
import { join } from "node:path";

import { desktopContext } from "@teyik0/furin-electrobun/server";
import { furinSync } from "@teyik0/furin/sync";
import { Effect, Result } from "effect";
import { Elysia, ElysiaStatus, problem, sse } from "elysia";

import { config } from "../../../../evlog.config";
import { sync } from "../../../sync";
import { instance } from "../../lib/instance";
import { logOperation } from "../../lib/logger.plugin";
import { accessPlugin } from "../access/plugin";
import { acceptOpenedTorrentSchema } from "../torrents/model";
import { torrentServicePlugin } from "../torrents/plugin";
import { updatesServicePlugin } from "../updates/plugin";
import { setDefaultTorrentApp, setDefaultTorrentFileApp } from "./helpers/associations";
import { openingsServicePlugin } from "./plugin";

export const desktopPlugin = new Elysia({
  name: "tofu-desktop-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(desktopContext)
  .use(torrentServicePlugin)
  .use(openingsServicePlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .use(updatesServicePlugin)
  // Host paths, native windows, dialogs and file openings belong to the host's own window.
  .guard({ idempotent: false, owner: true })
  .derive(({ desktop }) =>
    desktop ? { desktop } : problem(409, { detail: "This action requires the desktop app" }),
  )
  .get("/instance", () => instance)
  .post("/desktop/logs/open", async ({ desktop }) => {
    await config.drain.flush();
    return { opened: await desktop.native.openPath(join(instance.dataDir, "logs")) };
  })
  .get("/desktop/openings", async function* ({ request, torrentOpenings }) {
    // Register before the first list so no torrent opened in between is missed.
    const changes = on(torrentOpenings.events, "change", { signal: request.signal });
    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(async () => {
      await changes.return?.();
    });
    let done = false;
    while (!done) {
      yield sse({ data: torrentOpenings.list(), event: "openings" });
      // biome-ignore lint/performance/noAwaitInLoops: Each list follows the previous change.
      const next = await Effect.runPromise(
        Effect.result(Effect.tryPromise({ catch: (cause) => cause, try: () => changes.next() })),
      );
      if (Result.isFailure(next)) {
        if (request.signal.aborted) {
          return;
        }
        // biome-ignore lint/plugin: An unexpected stream failure is not an API failure; Elysia closes the stream.
        throw next.failure;
      }
      done = next.success.done === true;
    }
  })
  .post(
    "/desktop/openings/:id",
    { body: acceptOpenedTorrentSchema },
    ({ params, body, torrentOpenings }) =>
      Effect.runPromise(torrentOpenings.accept(params.id, body)),
  )
  .delete("/desktop/openings/:id", ({ params, torrentOpenings }) =>
    torrentOpenings.dismiss(params.id),
  )
  .post("/desktop/associations/torrent", ({ desktop }) =>
    process.platform === "linux"
      ? setDefaultTorrentApp(instance.profile, desktop)
      : setDefaultTorrentFileApp(instance.profile, desktop),
  )
  .post("/directory", async ({ desktop, torrents }) => {
    const [path] = await desktop.native.openFileDialog({
      allowsMultipleSelection: false,
      canChooseDirectory: true,
      canChooseFiles: false,
      startingFolder: torrents.settings().downloadPath,
    });
    return { path: path ?? null };
  })
  .post("/torrent-creation/source", async ({ desktop, torrents }) => {
    const selected = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise(() =>
          desktop.native.openFileDialog({
            allowsMultipleSelection: false,
            canChooseDirectory: true,
            canChooseFiles: true,
            startingFolder: torrents.settings().downloadPath,
          }),
        ),
      ),
    );
    if (Result.isFailure(selected)) {
      return problem(500, { detail: "Unable to open the source picker" });
    }
    const [path] = selected.success;
    return { path: path ?? null };
  })
  .post("/torrents/:id/reveal", async ({ desktop, torrents, params }) => {
    const detail = await torrents.detail(params.id);
    if (detail instanceof ElysiaStatus) {
      return detail;
    }
    return { opened: await desktop.native.openPath(detail.savePath) };
  })
  .post("/torrents/:id/files/:index/open", async ({ desktop, torrents, params }) => {
    const file = await torrents.file(params.id, Number(params.index));
    if (file instanceof ElysiaStatus) {
      return file;
    }
    return { opened: await desktop.native.openPath(file.path) };
  })
  .post("/desktop/open", async ({ desktop }) => {
    await desktop.open();
    return { ok: true };
  })
  .post("/desktop/browser", async ({ desktop }) => ({ opened: await desktop.browser.open("/") }))
  .post("/desktop/background", async ({ desktop, torrents }) => {
    if (!torrents.settings().runInBackground) {
      return problem(409, { detail: "Enable Run in background in settings first" });
    }
    if (!(await desktop.snapshot()).trayVisible) {
      return problem(503, { detail: "The menu bar icon is unavailable; the window stays open" });
    }
    await desktop.window.close();
    return { ok: true };
  })
  .post("/desktop/quit", ({ desktop }) => {
    Effect.runFork(
      Effect.tryPromise(() => desktop.quit()).pipe(
        Effect.delay("250 millis"),
        Effect.catch((error) =>
          Effect.sync(() =>
            logOperation("error", { component: "desktop", error, operation: "quit" }),
          ),
        ),
      ),
    );
    return { ok: true };
  })
  .post("/updates/open-download", async ({ desktop, updates }) => {
    if (updates.snapshot().status !== "available") {
      return problem(409, { detail: "No update available" });
    }
    return { opened: await desktop.browser.open("/api/updates/download") };
  });
