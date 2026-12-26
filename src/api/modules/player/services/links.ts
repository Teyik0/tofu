import { Context, Effect, Layer } from "effect";
import "@teyik0/furin/server-only";
import { and, eq, gt, isNull } from "drizzle-orm";
import { ElysiaStatus, problem } from "elysia";

import { authorizedDevices, mediaLinks } from "../../../../db/schema";
import { Database } from "../../../lib/db";
import { hash, randomToken } from "../../access/helpers/tokens";
import { TorrentClient } from "../../torrents/service";

export class MediaLinks extends Context.Service<MediaLinks, Effect.Success<typeof make>>()(
  "tofu/media-links",
) {}

const DEFAULT_TTL = 6 * 3_600_000;

/**
 * File-scoped, expiring, revocable playback links for players that cannot send this server's
 * session: external players and linked Tofu servers. Holding a link grants Range reads of one
 * file until it expires, is revoked, or its issuing device loses access.
 */
const make = Effect.gen(function* () {
  const db = yield* Database;
  const engine = yield* TorrentClient;

  const serviceReaders = new Map<string, { controller: AbortController; count: number }>();
  function serviceIssueForFile(input: {
    deviceId: string | null;
    fileIndex: number;
    torrentId: string;
  }) {
    const detail = engine.detail(input.torrentId);
    if (detail instanceof ElysiaStatus) {
      return detail;
    }
    const file = detail.files[input.fileIndex];
    if (!file) {
      return problem(404, { detail: "File not found" });
    }
    const now = Date.now();
    const token = randomToken(24);
    const id = crypto.randomUUID();
    const expiresAt = now + DEFAULT_TTL;
    db.insert(mediaLinks)
      .values({
        createdAt: now,
        deviceId: input.deviceId,
        expiresAt,
        fileIndex: file.index,
        fileLength: file.length,
        fileName: file.name,
        id,
        revokedAt: null,
        tokenHash: hash(token),
        torrentId: input.torrentId,
      })
      .run();
    return {
      expiresAt,
      id,
      path: `/media/x/${token}/${encodeURIComponent(file.name)}`,
      file: {
        complete: file.progress === 1,
        index: file.index,
        length: file.length,
        name: file.name,
      },
    };
  }
  function serviceDescribe(token: string) {
    const link = serviceResolve(token);
    if (!link) {
      return problem(404, { detail: "This playback link expired or was revoked" });
    }
    const detail = engine.detail(link.torrentId);
    if (detail instanceof ElysiaStatus) {
      return detail;
    }
    const file = detail.files[link.fileIndex];
    if (!file || file.length !== link.fileLength) {
      return problem(404, { detail: "This playback link expired or was revoked" });
    }
    return file;
  }
  function serviceResolve(token: string) {
    const now = Date.now();
    const row = db
      .select({ device: authorizedDevices, link: mediaLinks })
      .from(mediaLinks)
      .leftJoin(authorizedDevices, eq(authorizedDevices.id, mediaLinks.deviceId))
      .where(
        and(
          eq(mediaLinks.tokenHash, hash(token)),
          isNull(mediaLinks.revokedAt),
          gt(mediaLinks.expiresAt, now),
        ),
      )
      .get();
    if (!row || (row.link.deviceId !== null && (!row.device || row.device.revokedAt !== null))) {
      return null;
    }
    return row.link;
  }
  function serviceRead(id: string, expiresAt: number) {
    let active = serviceReaders.get(id);
    if (!active) {
      active = { controller: new AbortController(), count: 0 };
      serviceReaders.set(id, active);
    }
    active.count += 1;
    const signal = AbortSignal.any([
      active.controller.signal,
      AbortSignal.timeout(Math.max(0, expiresAt - Date.now())),
    ]);
    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        active.count -= 1;
        if (active.count === 0 && serviceReaders.get(id) === active) {
          serviceReaders.delete(id);
        }
      },
      signal,
    };
  }
  function serviceRevoke(deviceId: string | null, id: string) {
    const link = db.select().from(mediaLinks).where(eq(mediaLinks.id, id)).get();
    if (!link || link.deviceId !== deviceId) {
      return problem(404, { detail: "Playback link not found" });
    }
    db.update(mediaLinks).set({ revokedAt: Date.now() }).where(eq(mediaLinks.id, id)).run();
    serviceReaders.get(id)?.controller.abort();
    serviceReaders.delete(id);
    return { revoked: true as const };
  }

  return {
    describe: serviceDescribe,
    issueForFile: serviceIssueForFile,
    read: serviceRead,
    resolve: serviceResolve,
    revoke: serviceRevoke,
  };
});

export const mediaLinksLayer = Layer.effect(MediaLinks, make);
