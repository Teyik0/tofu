import { resolve } from "node:path";

import * as v from "valibot";

import type { AdoptedTorrent } from "../../torrents/helpers/entries";
import { torrentOrganizationSchema } from "../../torrents/model";
import type { ImportPlan } from "./plan";

const tagSchema = torrentOrganizationSchema.entries.tags;

function allowedTags(tags: string[]) {
  return [...new Set(tags.map((tag) => tag.trim()))].filter((tag) => v.is(tagSchema, [tag]));
}

export function adoptedTorrent(
  { complete, files, parsed, preview, torrent }: ImportPlan,
  categoryId: string | null,
): AdoptedTorrent | null {
  if (!(parsed && torrent.metadata) || preview.verdict === "refused") {
    return null;
  }
  return {
    checkedFirst: preview.verdict === "checked",
    complete,
    details: {
      activeSeconds: torrent.activeSeconds,
      ...(torrent.addedAt === null ? {} : { addedAt: torrent.addedAt }),
      categoryId,
      completedAt: complete ? torrent.completedAt : null,
      downloadLimit: torrent.downloadLimit,
      firstLastPriority: torrent.firstLastPriority,
      forceStart: torrent.forceStart,
      lastTransferAt: torrent.lastTransferAt,
      payloadUploaded: torrent.uploaded,
      received: torrent.received,
      seeding: torrent.seeding,
      seedSeconds: torrent.seedSeconds,
      strategy: torrent.strategy,
      superSeeding: torrent.superSeeding,
      tags: allowedTags(torrent.tags).slice(0, 64),
      uploaded: torrent.uploaded,
      uploadLimit: torrent.uploadLimit,
    },
    downloadPath: resolve(preview.savePath),
    finalPath: complete || preview.finalPath === null ? null : resolve(preview.finalPath),
    files: new Map(files.map(({ local, original, priority }) => [original, { local, priority }])),
    metadata: torrent.metadata,
    running: !torrent.stopped,
    trackers: torrent.trackers.length > 0 ? torrent.trackers : parsed.announce,
  };
}
