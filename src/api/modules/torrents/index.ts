import { networkInterfaces } from "node:os";

import { furinSync } from "@teyik0/furin/sync";
import { Effect } from "effect";
import { Elysia, ElysiaStatus, form, problem } from "elysia";

import { sync } from "../../../sync";
import { rank } from "../access/helpers/grants";
import { hash } from "../access/helpers/tokens";
import { accessPlugin } from "../access/plugin";
import type { Caller } from "../access/service";
import { storageRootsServicePlugin } from "../destinations/plugin";
import type { StorageRoots } from "../destinations/services/storage-roots";
import { mcpToolPlugin } from "../mcp/helpers/tools";
import { runBulkAction } from "./helpers/bulk";
import { mediaReaders, streamTorrentFile } from "./helpers/media";
import { hostDetail, libraryDetail } from "./helpers/projection";
import type { Settings, SettingsInput } from "./helpers/settings-model";
import { settingsPatchSchema } from "./helpers/settings-model";
import {
  addPeerSchema,
  banPeerSchema,
  bulkActionSchema,
  createTorrentSchema,
  filePrioritySchema,
  locateTorrentSchema,
  queueActionSchema,
  removeTorrentSchema,
  renameTorrentSchema,
  reuseSourceSchema,
  reuseTorrentSchema,
  seedingPreviewSchema,
  torrentCreationSchema,
  torrentOptionsSchema,
  torrentOrganizationSchema,
  trackersSchema,
  uploadTorrentSchema,
} from "./model";
import { torrentCreationServicePlugin, torrentServicePlugin } from "./plugin";
import type { TorrentClient } from "./service";
import { seedGeneratedTorrent } from "./services/creation";

type Member = Exclude<Caller, { kind: "anonymous" }>;

function mediaKey(caller: Caller) {
  return caller.kind === "device" ? caller.device.id : "owner";
}

/** Host paths, native background mode and deleting source files are changed by the owner only. */
function changesOwnerSettings(current: Settings, input: SettingsInput) {
  return (
    input.network !== undefined ||
    input.clearProxyPassword === true ||
    (input.downloadPath !== undefined && input.downloadPath !== current.downloadPath) ||
    (input.incompletePath !== undefined && input.incompletePath !== current.incompletePath) ||
    (input.notifyOnCompletion !== undefined &&
      input.notifyOnCompletion !== current.notifyOnCompletion) ||
    (input.runInBackground !== undefined && input.runInBackground !== current.runInBackground) ||
    (input.deleteTorrentFileAfterAdd !== undefined &&
      input.deleteTorrentFileAfterAdd !== current.deleteTorrentFileAfterAdd)
  );
}

function mayDeleteFiles(caller: Member) {
  return caller.kind === "owner" || caller.device.canDeleteFiles;
}

async function refusedCategory(
  caller: Member,
  torrents: TorrentClient["Service"],
  storageRoots: StorageRoots["Service"],
  categoryId: string | null,
) {
  if (caller.kind === "owner") {
    return;
  }
  const destination = torrents
    .snapshot(null, false)
    .destinations.find((item) => item.id === (categoryId ?? "default"));
  if (!destination) {
    return problem(404, { detail: "Category not found" });
  }
  if (!(await Effect.runPromise(storageRoots.contains(destination.downloadPath)))) {
    return problem(403, {
      detail: "Choose a category inside one of the server's storage locations",
    });
  }
}

export const torrentPlugin = new Elysia({
  name: "tofu-torrent-api",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .use(torrentServicePlugin)
  .use(storageRootsServicePlugin)
  .use(accessPlugin)
  .use(mcpToolPlugin)
  .use(furinSync(sync))
  .use(torrentCreationServicePlugin)
  .get("/torrent-network/interfaces", { owner: true }, () =>
    Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
      (addresses ?? []).map(({ address, family }) => ({ address, family, name })),
    ),
  )
  .post(
    "/torrent-creation",
    { body: torrentCreationSchema, idempotent: false, owner: true },
    async ({ body, torrentCreation, torrents, server, request }) => {
      server?.timeout(request, 0);
      const created = await Effect.runPromise(torrentCreation.create(body));
      if (created instanceof ElysiaStatus) {
        return created;
      }
      if (body.startSeeding) {
        const seeded = await Effect.runPromise(
          seedGeneratedTorrent(torrents, created.bytes, created.directory),
        );
        if (seeded instanceof ElysiaStatus) {
          return seeded;
        }
      }
      return form({
        torrent: new File([created.bytes], created.filename, { type: "application/x-bittorrent" }),
      });
    },
  )
  .guard({ idempotent: false })
  .get("/settings", { administration: true }, ({ torrents }) => torrents.settings())
  .patch(
    "/settings",
    { administration: true, body: settingsPatchSchema },
    async ({ caller, torrents, torrentFolders, body, server, request }) => {
      if (caller.kind !== "owner" && changesOwnerSettings(torrents.settings(), body)) {
        return problem(403, { detail: "Change this on the server itself" });
      }
      if (body.network || body.clearProxyPassword || body.downloadPath !== undefined) {
        server?.timeout(request, 0);
      }
      const settings = await torrents.updateSettings(body);
      if (settings instanceof ElysiaStatus) {
        return settings;
      }
      // The default thread follows the download folder.
      Effect.runSync(torrentFolders.sync);
      return settings;
    },
  )
  .post(
    "/torrents/reuse/preview",
    { body: reuseSourceSchema, management: true },
    ({ torrents, body, caller, server, request }) => {
      server?.timeout(request, 0);
      if (body.sourceDirectory !== undefined && caller.kind !== "owner") {
        return problem(403, {
          detail: "Only the owner can select an arbitrary source folder on the host",
        });
      }
      return torrents.previewReuse(body);
    },
  )
  .post(
    "/torrents/reuse",
    { body: reuseTorrentSchema, management: true },
    ({ torrents, body, caller, server, request }) => {
      server?.timeout(request, 0);
      if (body.sourceDirectory !== undefined && caller.kind !== "owner") {
        return problem(403, {
          detail: "Only the owner can select an arbitrary source folder on the host",
        });
      }
      return torrents.startReuse(body);
    },
  )
  .get("/torrents/reuse/:operationId", { management: true }, ({ torrents, params }) =>
    torrents.reuseProgress(params.operationId),
  )
  .post("/torrents/reuse/:operationId/cancel", { management: true }, ({ torrents, params }) =>
    torrents.cancelReuse(params.operationId),
  )
  .get(
    "/torrents/:id",
    {
      mcp: {
        description: "Return one torrent with its files. Use an id from list_torrents.",
        name: "get_torrent",
      },
      playback: true,
    },
    async ({ torrents, params }) => {
      const detail = await torrents.detail(params.id);
      if (detail instanceof ElysiaStatus) {
        return detail;
      }
      return libraryDetail(detail);
    },
  )
  .get("/torrents/:id/host", { administration: true }, async ({ torrents, params }) => {
    const detail = await torrents.detail(params.id);
    if (detail instanceof ElysiaStatus) {
      return detail;
    }
    return hostDetail(detail, torrents.snapshot(null, false));
  })
  .post(
    "/torrents",
    {
      body: createTorrentSchema,
      management: true,
      mcp: {
        description:
          "Add a magnet link or the URL of a torrent file, given in source. Choose a destinationId from list_torrents instead of a downloadPath.",
        name: "add_torrent",
      },
    },
    ({ torrents, body, caller, request }) => {
      if (body.downloadPath !== undefined && caller.kind !== "owner") {
        return problem(403, { detail: "Choose one of the server's threads" });
      }
      const key = request.headers.get("idempotency-key");
      return torrents.add(body.source, {
        ...body,
        operationKey: key ? hash(`${caller.principal}:add:${key}`) : undefined,
        publicOnly: caller.kind !== "owner",
      });
    },
  )
  .post(
    "/torrents/file",
    { body: uploadTorrentSchema, management: true },
    async ({ torrents, body, caller, request }) => {
      if (body.downloadPath !== undefined && caller.kind !== "owner") {
        return problem(403, { detail: "Choose one of the server's threads" });
      }
      return torrents.add(new Uint8Array(await body.file.arrayBuffer()), {
        destinationId: body.destinationId,
        downloadPath: body.downloadPath,
        operationKey: request.headers.has("idempotency-key")
          ? hash(`${caller.principal}:add:${request.headers.get("idempotency-key")}`)
          : undefined,
        paused: body.paused === "true",
        trackers: body.trackers?.split("\n"),
      });
    },
  )
  .post(
    "/torrents/:id/pause",
    { management: true, mcp: { description: "Pause one torrent.", name: "pause_torrent" } },
    ({ torrents, params }) => torrents.pause(params.id),
  )
  .put(
    "/torrents/:id/organization",
    { body: torrentOrganizationSchema, management: true },
    async ({ torrents, storageRoots, caller, params, body, server, request }) => {
      if (body.autoManaged) {
        server?.timeout(request, 0);
      }
      const refused = body.autoManaged
        ? await refusedCategory(caller, torrents, storageRoots, body.categoryId)
        : undefined;
      if (refused) {
        return refused;
      }
      return torrents.updateOrganization(params.id, body);
    },
  )
  .post(
    "/torrents/:id/resume",
    { management: true, mcp: { description: "Resume one torrent.", name: "resume_torrent" } },
    ({ torrents, params }) => torrents.resume(params.id),
  )
  .patch(
    "/torrents/:id/options",
    { body: torrentOptionsSchema, management: true },
    ({ torrents, params, body }) => torrents.updateOptions(params.id, body),
  )
  .post(
    "/torrents/:id/queue",
    { body: queueActionSchema, management: true },
    ({ torrents, params, body }) => torrents.moveQueue(params.id, body.position),
  )
  .post(
    "/torrents/:id/ban",
    { administration: true, body: banPeerSchema },
    ({ torrents, params, body }) => torrents.banPeer(params.id, body.address),
  )
  .post("/torrents/:id/announce", { management: true }, ({ torrents, params }) =>
    torrents.reannounce(params.id),
  )
  .post("/torrents/:id/verify", { management: true }, ({ torrents, params, server, request }) => {
    server?.timeout(request, 0);
    return torrents.verify(params.id);
  })
  .post("/torrents/:id/repair", { management: true }, ({ torrents, params, server, request }) => {
    server?.timeout(request, 0);
    return torrents.repair(params.id);
  })
  .post(
    "/torrents/:id/rename",
    { body: renameTorrentSchema, owner: true },
    ({ torrents, params, body, server, request }) => {
      server?.timeout(request, 0);
      return torrents.rename(params.id, body);
    },
  )
  .post(
    "/torrents/:id/locate",
    { body: locateTorrentSchema, owner: true },
    ({ torrents, params, body, server, request }) => {
      server?.timeout(request, 0);
      return torrents.locate(params.id, body.downloadPath);
    },
  )
  .put(
    "/torrents/:id/trackers",
    { administration: true, body: trackersSchema },
    ({ torrents, params, body }) => torrents.replaceTrackers(params.id, body.urls),
  )
  .delete(
    "/torrents/:id",
    {
      body: removeTorrentSchema,
      management: true,
      mcp: {
        description:
          "Remove one torrent. deleteFiles also deletes its downloaded files, which cannot be undone.",
        name: "remove_torrent",
      },
    },
    ({ torrents, params, body, caller, request }) => {
      if (body.deleteFiles && !mayDeleteFiles(caller)) {
        return problem(403, { detail: "Deleting downloaded files is not allowed for this device" });
      }
      return torrents.remove(
        params.id,
        body.deleteFiles,
        request.headers.has("idempotency-key")
          ? hash(`${caller.principal}:remove:${request.headers.get("idempotency-key")}`)
          : undefined,
      );
    },
  )
  .put(
    "/torrents/:id/files/:index",
    { body: filePrioritySchema, management: true },
    ({ torrents, params, body }) =>
      torrents.priority(params.id, Number(params.index), body.priority),
  )
  .post(
    "/torrents/:id/peers",
    { administration: true, body: addPeerSchema },
    ({ torrents, params, body }) => torrents.addPeer(params.id, body.peer),
  )
  .post(
    "/seeding/preview",
    { body: seedingPreviewSchema, management: true },
    ({ torrents, body }) => torrents.previewSeeding(body),
  )
  .get("/seeding/removals", { administration: true }, ({ torrents }) => torrents.recentRemovals())
  .post(
    "/bulk",
    { body: bulkActionSchema, management: true },
    async ({ access, torrents, storageRoots, caller, body, server, request, set }) => {
      server?.timeout(request, 0);
      const deleteFiles = body.action === "remove" && body.deleteFiles;
      if (deleteFiles && !mayDeleteFiles(caller)) {
        return problem(403, { detail: "Deleting downloaded files is not allowed for this device" });
      }
      const key = request.headers.get("idempotency-key");
      const results = await runBulkAction(
        body,
        body.action === "remove"
          ? body.torrents.map((torrent) => torrent.id)
          : (body.ids ?? torrents.snapshot(null, false).torrents.map((torrent) => torrent.id)),
        {
          categoryRefusal:
            body.action === "category"
              ? await refusedCategory(caller, torrents, storageRoots, body.categoryId)
              : undefined,
          engine: torrents,
          refusal() {
            const grants = access.currentGrants(caller);
            if (!grants || rank(grants.role) < rank("management")) {
              return problem(403, {
                detail: "This device no longer has Management access to this server",
              });
            }
            if (deleteFiles && !grants.canDeleteFiles) {
              return problem(403, {
                detail: "Deleting downloaded files is no longer allowed for this device",
              });
            }
          },
          removalKey: (id) => (key ? hash(`${caller.principal}:remove:${key}:${id}`) : undefined),
        },
      );
      if (results.some((result) => result.outcome === "failed")) {
        set.status = 207;
      }
      return { results };
    },
  )
  .get(
    "/torrents/:id/files/:index/availability",
    { personal: true },
    async ({ torrents, params }) => {
      const result = await torrents.file(params.id, Number(params.index));
      if (result instanceof ElysiaStatus) {
        return result;
      }
      return { ok: true };
    },
  )
  // The player reads media through ranged requests; the trailing name gives VLC the extension.
  .head(
    "/torrents/:id/files/:index/stream/:name",
    { personal: true },
    async ({ torrents, params }) => {
      // The size comes from torrent metadata, so this answers before any piece arrives.
      const detail = await torrents.detail(params.id);
      if (detail instanceof ElysiaStatus) {
        return detail;
      }
      const file = detail.files[Number(params.index)];
      if (!file) {
        return problem(404, { detail: "File not found" });
      }
      return new Response(null, {
        headers: {
          "accept-ranges": "bytes",
          "content-length": String(file.length),
          "content-type": Bun.file(file.name).type,
        },
      });
    },
  )
  .get(
    "/torrents/:id/files/:index/stream/:name",
    { personal: true },
    ({ access, caller, torrents, params, request, server, set }) => {
      // Reserve before the first await so concurrent requests cannot exceed the budget.
      const reserved = mediaReaders.reserve(mediaKey(caller));
      if (!reserved) {
        set.headers["retry-after"] = "2";
        return problem(429, { detail: "Too many simultaneous media reads. Try again shortly" });
      }
      const reading = access.callerReader(caller, request);
      const release = () => {
        reading.release();
        reserved();
      };
      return streamTorrentFile({
        engine: torrents,
        headers: {},
        id: params.id,
        index: Number(params.index),
        range: request.headers.get("range"),
        release,
        set,
        signal: reading.signal,
        timeout: (seconds) => server?.timeout(request, seconds),
      });
    },
  )
  .get(
    "/torrents/:id/files/:index/content",
    { personal: true },
    async ({ access, caller, torrents, params, request, set }) => {
      const reserved = mediaReaders.reserve(mediaKey(caller));
      if (!reserved) {
        set.headers["retry-after"] = "2";
        return problem(429, { detail: "Too many simultaneous media reads. Try again shortly" });
      }
      const reading = access.callerReader(caller, request);
      const release = () => {
        reading.release();
        reserved();
      };
      // Saving requires the complete file; the read itself is the same bounded stream as playback.
      const file = await torrents.file(params.id, Number(params.index));
      if (file instanceof ElysiaStatus) {
        release();
        return file;
      }
      return streamTorrentFile({
        engine: torrents,
        headers: {
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        },
        id: params.id,
        index: Number(params.index),
        range: null,
        release,
        set,
        signal: reading.signal,
      });
    },
  );
