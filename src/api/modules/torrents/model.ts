import * as v from "valibot";

import { updateDestinationSchema } from "../destinations/model";
import type { FileIdentity } from "./helpers/file-identity";
import {
  seedingLimitsSchema,
  seedingRuleSchema,
  trackerHostSchema,
  trackerSeedingSchema,
} from "./helpers/settings-model";

export const trackersSchema = v.strictObject({
  urls: v.pipe(v.array(v.pipe(v.string(), v.maxLength(2048))), v.maxLength(100)),
});

export const createTorrentSchema = v.strictObject({
  destinationId: v.optional(v.string()),
  downloadPath: v.optional(v.string()),
  paused: v.boolean(),
  source: v.pipe(v.string(), v.minLength(1), v.maxLength(65_536)),
  trackers: v.optional(trackersSchema.entries.urls),
});

export const uploadTorrentSchema = v.strictObject({
  destinationId: v.optional(v.string()),
  downloadPath: v.optional(v.string()),
  file: v.pipe(v.file(), v.maxSize(8_388_608)),
  paused: v.picklist(["true", "false"]),
  trackers: v.optional(
    v.pipe(
      v.string(),
      v.check(
        (value) => v.is(trackersSchema.entries.urls, value.split("\n")),
        "Enter at most 100 tracker URLs of at most 2048 characters",
      ),
    ),
  ),
});

export const acceptOpenedTorrentSchema = v.strictObject({
  destinationId: v.string(),
  paused: v.boolean(),
  trackers: v.optional(trackersSchema.entries.urls),
});

export const removeTorrentSchema = v.strictObject({ deleteFiles: v.boolean() });

export const locateTorrentSchema = v.strictObject({
  // The dialog sends the trimmed folder, so whitespace-only input fails validation in the form.
  downloadPath: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4096)),
});

export const filePrioritySchema = v.strictObject({
  priority: v.union([v.literal("skip"), v.literal("normal"), v.literal("high")]),
});

export const addPeerSchema = v.strictObject({
  peer: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
});

export const torrentOptionsSchema = v.partial(
  v.strictObject({
    downloadLimit: v.pipe(v.number(), v.integer(), v.minValue(-1)),
    firstLastPriority: v.boolean(),
    forceStart: v.boolean(),
    seeding: seedingRuleSchema,
    strategy: v.picklist(["rarest", "sequential"]),
    superSeeding: v.boolean(),
    uploadLimit: v.pipe(v.number(), v.integer(), v.minValue(-1)),
  }),
);

export const banPeerSchema = v.strictObject({
  address: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
});

export const queueActionSchema = v.strictObject({
  position: v.picklist(["top", "up", "down", "bottom"]),
});

export const torrentOrganizationSchema = v.strictObject({
  autoManaged: v.boolean(),
  categoryId: v.nullable(v.pipe(v.string(), v.maxLength(128))),
  tags: v.pipe(
    v.array(
      v.pipe(
        v.string(),
        v.trim(),
        v.minLength(1),
        v.maxLength(64),
        v.check((value) => !value.includes(","), "Tags cannot contain commas"),
      ),
    ),
    v.maxLength(64),
    v.check((values) => new Set(values).size === values.length, "Tags must be unique"),
  ),
});

const bulkIdsSchema = v.pipe(
  v.array(v.pipe(v.string(), v.maxLength(128))),
  v.minLength(1),
  v.maxLength(10_000),
);

export const seedingPreviewSchema = v.variant("change", [
  v.strictObject({
    change: v.literal("settings"),
    seeding: v.optional(seedingLimitsSchema),
    trackerSeeding: v.optional(trackerSeedingSchema),
  }),
  v.strictObject({
    change: v.literal("category"),
    id: v.pipe(v.string(), v.maxLength(128)),
    seeding: v.nullable(seedingRuleSchema),
  }),
  v.strictObject({
    change: v.literal("delete-category"),
    id: v.pipe(v.string(), v.maxLength(128)),
  }),
  v.strictObject({
    categoryId: torrentOrganizationSchema.entries.categoryId,
    change: v.literal("move"),
    ids: bulkIdsSchema,
  }),
]);

export const bulkActionSchema = v.variant("action", [
  v.strictObject({
    action: v.picklist(["pause", "resume"]),
    ids: v.optional(bulkIdsSchema),
  }),
  v.strictObject({ action: v.picklist(["verify", "announce"]), ids: bulkIdsSchema }),
  v.strictObject({
    action: v.literal("category"),
    categoryId: torrentOrganizationSchema.entries.categoryId,
    ids: bulkIdsSchema,
  }),
  v.strictObject({
    action: v.literal("tags"),
    add: torrentOrganizationSchema.entries.tags,
    ids: bulkIdsSchema,
    remove: torrentOrganizationSchema.entries.tags,
  }),
  v.strictObject({
    action: v.literal("remove"),
    deleteFiles: v.boolean(),
    torrents: v.pipe(
      v.array(v.strictObject({ addedAt: v.number(), id: v.pipe(v.string(), v.maxLength(128)) })),
      v.minLength(1),
      v.maxLength(10_000),
    ),
  }),
]);

export type BulkAction = v.InferOutput<typeof bulkActionSchema>;

export type BulkResult =
  | { id: string; outcome: "done" | "started" }
  | { detail: string; id: string; outcome: "failed"; status: number };

export const tagListInputSchema = v.pipe(
  v.string(),
  v.transform((value) => [
    ...new Set(
      value
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ]),
  torrentOrganizationSchema.entries.tags,
);

export const bulkTagsFormSchema = v.strictObject({
  add: tagListInputSchema,
  remove: torrentOrganizationSchema.entries.tags,
});

export const addTorrentFormSchema = v.pipe(
  v.strictObject({
    destinationId: v.string(),
    file: v.nullable(uploadTorrentSchema.entries.file),
    paused: v.boolean(),
    source: v.string(),
    trackers: v.string(),
  }),
  v.forward(
    v.partialCheck(
      [["source"], ["file"]],
      (input) =>
        input.file !== null || v.is(createTorrentSchema.entries.source, input.source.trim()),
      "Choose a torrent file or enter a magnet link or URL",
    ),
    ["source"],
  ),
);
const ruleInput = v.pipe(
  v.string(),
  v.transform((value) => (value.trim() === "" ? null : Number(value))),
);
export const seedingRuleFormSchema = v.strictObject({
  action: v.pipe(
    v.picklist(["inherit", "pause", "remove"]),
    v.transform((value) => (value === "inherit" ? null : value)),
  ),
  inactiveMinutes: v.pipe(ruleInput, seedingRuleSchema.entries.inactiveMinutes),
  minutes: v.pipe(ruleInput, seedingRuleSchema.entries.minutes),
  ratio: v.pipe(ruleInput, seedingRuleSchema.entries.ratio),
});
export const trackerRuleFormSchema = v.strictObject({
  host: trackerHostSchema,
  limits: seedingRuleFormSchema,
});
export const destinationFormSchema = v.pipe(
  v.strictObject({
    autoAddTorrentFiles: v.boolean(),
    deleteTorrentFile: v.picklist(["inherit", "always", "never"]),
    destinationIcon: updateDestinationSchema.entries.icon.wrapped,
    incompleteMode: v.picklist(["inherit", "direct", "custom"]),
    incompletePath: v.pipe(v.string(), v.trim(), v.maxLength(4096)),
    moveFiles: v.boolean(),
    name: updateDestinationSchema.entries.name,
    path: updateDestinationSchema.entries.downloadPath,
    pinned: v.boolean(),
    seeding: seedingRuleFormSchema,
  }),
  v.forward(
    v.partialCheck(
      [["incompleteMode"], ["incompletePath"]],
      (input) => input.incompleteMode !== "custom" || input.incompletePath !== "",
      "Enter the folder for incomplete downloads",
    ),
    ["incompletePath"],
  ),
);
export const dropTorrentFormSchema = v.pipe(
  v.strictObject({ destinationId: v.string(), name: v.string(), path: v.string() }),
  v.forward(
    v.partialCheck(
      [["destinationId"], ["name"]],
      (input) =>
        input.destinationId !== "new" || v.is(updateDestinationSchema.entries.name, input.name),
      "Enter a tab name of at most 80 characters",
    ),
    ["name"],
  ),
  v.forward(
    v.partialCheck(
      [["destinationId"], ["path"]],
      (input) =>
        input.destinationId !== "new" ||
        v.is(updateDestinationSchema.entries.downloadPath, input.path),
      "Enter a download folder of at most 4096 characters",
    ),
    ["path"],
  ),
);
export const trackersFormSchema = v.strictObject({ trackers: v.string() });
export const peerFormSchema = v.pipe(
  v.strictObject({ source: v.string() }),
  v.forward(
    v.partialCheck(
      [["source"]],
      (input) => v.is(addPeerSchema.entries.peer, input.source.trim()),
      "Enter a peer address",
    ),
    ["source"],
  ),
);
export const openTorrentFormSchema = v.strictObject({
  destinationId: v.string(),
  paused: v.boolean(),
  trackers: v.string(),
});
export const categoryFormSchema = v.strictObject({ categoryId: v.string() });
export const removeTorrentFormSchema = v.strictObject({ removeFiles: v.boolean() });

export const torrentCreationSchema = v.strictObject({
  comment: v.pipe(v.string(), v.maxLength(4096)),
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(4096)),
  pieceSize: v.picklist(["auto", "16384", "65536", "262144", "1048576", "4194304"]),
  private: v.boolean(),
  startSeeding: v.boolean(),
  trackers: trackersSchema.entries.urls,
});

export type TorrentCreationInput = v.InferOutput<typeof torrentCreationSchema>;

const invalidName = /[<>:"/\\|?*\p{Cc}]/u;
const reservedName = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
const drivePath = /^[a-z]:/iu;

export const renameTorrentSchema = v.strictObject({
  name: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(255),
    v.check(
      (name) =>
        !(
          invalidName.test(name) ||
          reservedName.test(name) ||
          name === "." ||
          name === ".." ||
          name.endsWith(".") ||
          name.endsWith(" ")
        ),
      "Choose a single valid file or folder name",
    ),
  ),
  path: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(4096),
    v.check(
      (path) =>
        !(path.includes("\\") || path.includes("\0") || drivePath.test(path)) &&
        path.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."),
      "Choose a relative path inside this torrent",
    ),
  ),
});

export type TorrentRenameInput = v.InferOutput<typeof renameTorrentSchema>;

export const reuseSourceSchema = v.strictObject({
  sourceDirectory: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(4096))),
  sourceId: v.optional(v.pipe(v.string(), v.minLength(40), v.maxLength(40))),
  torrent: v.pipe(v.string(), v.maxLength(11_184_812), v.base64()),
});

export const reuseTorrentSchema = v.strictObject({
  ...reuseSourceSchema.entries,
  destinationId: v.string(),
  files: v.pipe(
    v.array(
      v.strictObject({
        index: v.pipe(v.number(), v.integer(), v.minValue(0)),
        sourcePath: v.pipe(
          v.string(),
          v.minLength(1),
          v.maxLength(4096),
          v.check(
            (path) =>
              !(path.includes("\\") || path.includes("\0")) &&
              path.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
            "Choose a relative source file",
          ),
        ),
      }),
    ),
    v.maxLength(10_000),
  ),
  operationId: v.pipe(v.string(), v.uuid()),
  paused: v.boolean(),
});

export const reusePreviewFormSchema = v.pipe(
  v.strictObject({
    sourceDirectory: v.string(),
    sourceId: v.pipe(v.string(), v.minLength(1, "Choose an existing source torrent or folder")),
    torrentFile: v.pipe(
      v.nullable(v.pipe(v.file(), v.maxSize(8_388_608))),
      v.check((value) => value !== null, "Choose a .torrent file"),
    ),
  }),
  v.forward(
    v.partialCheck(
      [["sourceId"], ["sourceDirectory"]],
      (input) => input.sourceId !== "directory" || input.sourceDirectory.trim().length > 0,
      "Enter the source folder on this host",
    ),
    ["sourceDirectory"],
  ),
);

export type ReuseSource = v.InferOutput<typeof reuseSourceSchema>;
export type ReuseTorrentInput = v.InferOutput<typeof reuseTorrentSchema>;

export interface ReuseProgress {
  message: string | null;
  stage: "preparing" | "verifying" | "committing" | "done" | "failed" | "cancelled";
  total: number;
  verified: number;
}

export interface ReuseJournal {
  files: (FileIdentity & { path: string; size: number; mtimeMs: number })[];
  fingerprint: string;
  paused: boolean;
  progress: ReuseProgress;
  root: string;
  rootIdentity: FileIdentity;
}

export interface DetachJournal {
  committed: boolean;
  files: {
    path: string;
    source: FileIdentity & { size: number; mtimeMs: number };
    copy?: FileIdentity;
  }[];
  previousRoot: string;
  previousRootIdentity: FileIdentity & { canonicalPath?: string };
  root: string;
  rootIdentity: FileIdentity;
}

export const completionWebhookSchema = v.strictObject({
  url: v.nullable(
    v.pipe(
      v.string(),
      v.trim(),
      v.maxLength(4096),
      v.check((value) => {
        const url = URL.parse(value);
        return Boolean(
          url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password,
        );
      }, "Enter an HTTP or HTTPS address without username/password credentials"),
    ),
  ),
});
