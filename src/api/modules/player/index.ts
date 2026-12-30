import "@teyik0/furin/server-only";
import { existsSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";

import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia, ElysiaStatus, problem, t } from "elysia";
import { version } from "libvlc-wasm/package.json";

import { sync } from "../../../sync";
import { loggerPlugin } from "../../lib/logger.plugin";
import { accessPlugin } from "../access/plugin";
import { mediaReaders, streamTorrentFile } from "../torrents/helpers/media";
import { torrentServicePlugin } from "../torrents/plugin";
import {
  mediaKeyParamsSchema,
  mediaLinkRevokeSchema,
  mediaLinkSchema,
  positionSchema,
} from "./model";
import { mediaLinksServicePlugin, playbackPositionsServicePlugin } from "./plugin";

// Builds copy the engine next to the server bundle; development and tests run from the project
// root and read it from node_modules.
const bundled = join(import.meta.dir, "libvlc-wasm");
const engineRoot = existsSync(bundled)
  ? bundled
  : dirname(Bun.resolveSync("libvlc-wasm/package.json", process.cwd()));

async function engineFile(params: { version: string; "*": string }, head: boolean) {
  const path = normalize(join(engineRoot, params["*"]));
  const file = Bun.file(path);
  if (params.version !== version || !path.startsWith(engineRoot + sep) || !(await file.exists())) {
    return problem(404, { detail: "Player file not found" });
  }
  // The version in the URL changes with each engine release.
  const cacheControl = "private, max-age=31536000, immutable";
  return head
    ? new Response(null, {
        headers: {
          "cache-control": cacheControl,
          "content-length": String(file.size),
          "content-type": file.type,
        },
      })
    : new Response(file, { headers: { "cache-control": cacheControl } });
}

export const playerPlugin = new Elysia({
  name: "tofu-player-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(accessPlugin)
  .use(loggerPlugin)
  .guard({ personal: true })
  .post(
    "/player/diagnostics",
    {
      body: t.Object(
        {
          audioState: t.String({ maxLength: 32 }),
          buffering: t.Number({ maximum: 1, minimum: 0 }),
          engineMessages: t.Array(t.String({ maxLength: 1024 }), { maxItems: 8 }),
          fileIndex: t.Integer({ minimum: 0 }),
          message: t.String({ maxLength: 2048 }),
          operation: t.Union([
            t.Literal("start"),
            t.Literal("play"),
            t.Literal("pause"),
            t.Literal("engine"),
            t.Literal("media"),
          ]),
          playbackState: t.String({ maxLength: 32 }),
          time: t.Number({ minimum: 0 }),
          torrentId: t.String({ maxLength: 64 }),
        },
        { additionalProperties: false },
      ),
    },
    ({ body, log }) => {
      const { message, operation, ...context } = body;
      log.set({
        component: "player",
        context: { ...context, engineVersion: version },
        error: { message },
        operation,
      });
      log.setLevel("error");
      return { ok: true };
    },
  )
  .guard({
    transform({ set }) {
      // The engine's workers must remain cross-origin isolated as well as the document.
      set.headers["cross-origin-embedder-policy"] = "require-corp";
      set.headers["cross-origin-resource-policy"] = "same-origin";
    },
  })
  // The engine reads fonts as lazy files, which first ask for their size with HEAD.
  .head("/player/engine/:version/*", ({ params }) => engineFile(params, true))
  .get("/player/engine/:version/*", ({ params }) => engineFile(params, false));

/** Playback progress belongs to the caller's profile: the owner's, or the paired device's. */
export const playbackPositionsPlugin = new Elysia({
  name: "tofu-playback-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(playbackPositionsServicePlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .guard({ idempotent: false, personal: true })
  .get(
    "/playback/positions/:mediaKey",
    { params: mediaKeyParamsSchema },
    ({ caller, playback, params }) =>
      Effect.runPromise(
        playback.readPosition(
          caller.kind === "owner" ? "owner" : caller.device.profileId,
          params.mediaKey,
        ),
      ),
  )
  .put(
    "/playback/positions/:mediaKey",
    { body: positionSchema, params: mediaKeyParamsSchema },
    ({ body, caller, playback, params }) =>
      Effect.runPromise(
        playback.recordPosition(
          caller.kind === "owner" ? "owner" : caller.device.profileId,
          params.mediaKey,
          body,
        ),
      ),
  );

/** Lets an isolated player on another origin read the file without credentials. */
const crossOrigin = {
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "accept-ranges, content-length, content-range",
  "cross-origin-resource-policy": "cross-origin",
  "referrer-policy": "no-referrer",
};

export const mediaLinksApiPlugin = new Elysia({
  name: "tofu-media-links-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(torrentServicePlugin)
  .use(mediaLinksServicePlugin)
  .use(accessPlugin)
  .use(furinSync(sync))
  .guard({ idempotent: false })
  .post(
    "/media-links",
    { body: mediaLinkSchema, personal: true },
    ({ body, caller, mediaLinks }) => {
      const link = mediaLinks.issueForFile({
        deviceId: caller.kind === "device" ? caller.device.id : null,
        fileIndex: body.fileIndex,
        torrentId: body.torrentId,
      });
      if (link instanceof ElysiaStatus) {
        return link;
      }
      return {
        expiresAt: link.expiresAt,
        file: link.file,
        id: link.id,
        url: `${caller.origin}${link.path}`,
      };
    },
  )
  // Linked servers may call exact paths only, so they revoke through this static route.
  .post(
    "/media-links/revoke",
    { body: mediaLinkRevokeSchema, personal: true },
    ({ body, caller, mediaLinks }) =>
      mediaLinks.revoke(caller.kind === "device" ? caller.device.id : null, body.id),
  )
  .delete("/media-links/:id", { personal: true }, ({ caller, mediaLinks, params }) =>
    mediaLinks.revoke(caller.kind === "device" ? caller.device.id : null, params.id),
  );

/** Public capability URLs: the path token is the only credential. */
export const mediaLinksPlugin = new Elysia({
  name: "tofu-media-links",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(torrentServicePlugin)
  .use(mediaLinksServicePlugin)
  .use(accessPlugin)
  .options(
    "/media/x/:token/:name",
    { public: true },
    () =>
      new Response(null, {
        headers: {
          ...crossOrigin,
          "access-control-allow-headers": "range",
          "access-control-allow-methods": "GET, HEAD",
          "access-control-max-age": "600",
        },
        status: 204,
      }),
  )
  .head("/media/x/:token/:name", { public: true }, ({ mediaLinks, params }) => {
    const file = mediaLinks.describe(params.token);
    if (file instanceof ElysiaStatus) {
      return file;
    }
    return new Response(null, {
      headers: {
        ...crossOrigin,
        "accept-ranges": "bytes",
        "content-length": String(file.length),
        "content-type": Bun.file(file.name).type,
      },
    });
  })
  .get(
    "/media/x/:token/:name",
    { public: true },
    ({ access, mediaLinks, params, request, server, set, torrents }) => {
      const link = mediaLinks.resolve(params.token);
      if (!link) {
        return problem(404, { detail: "This playback link expired or was revoked" });
      }
      const release = mediaReaders.reserve(link.deviceId ?? `link:${link.id}`);
      if (!release) {
        set.headers["retry-after"] = "2";
        return problem(429, { detail: "Too many simultaneous media reads. Try again shortly" });
      }
      // Revoking the issuing device ends reads through its links too.
      const reading = mediaLinks.read(link.id, link.expiresAt);
      const signal = AbortSignal.any([
        request.signal,
        reading.signal,
        access.deviceSignal(link.deviceId ?? "owner-media-links"),
      ]);
      Object.assign(set.headers, crossOrigin);
      return streamTorrentFile({
        engine: torrents,
        headers: crossOrigin,
        id: link.torrentId,
        index: link.fileIndex,
        range: request.headers.get("range"),
        release: () => {
          reading.release();
          release();
        },
        set,
        signal,
        timeout: (seconds) => server?.timeout(request, seconds),
      });
    },
  );
