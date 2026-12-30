import * as v from "valibot";

const path = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4096));

export const qbittorrentImportSchema = v.strictObject({
  folder: v.optional(path),
  replacements: v.pipe(v.array(v.strictObject({ from: path, to: path })), v.maxLength(50)),
});

export const startQbittorrentImportSchema = v.strictObject({
  ...qbittorrentImportSchema.entries,
  closed: v.boolean(),
  torrents: v.pipe(
    v.array(v.pipe(v.string(), v.maxLength(40))),
    v.minLength(1),
    v.maxLength(100_000),
  ),
});

export type StartQbittorrentImport = v.InferOutput<typeof startQbittorrentImportSchema>;

export type QbittorrentImportInput = v.InferOutput<typeof qbittorrentImportSchema>;

export interface ImportPreviewTorrent {
  category: string | null;
  finalPath: string | null;
  id: string;
  length: number;
  magnet: string | null;
  name: string;
  notes: string[];
  originalPath: string;
  paths: string[];
  reason: string | null;
  savePath: string;
  sourceId: string;
  stopped: boolean;
  verdict: "accepted" | "checked" | "refused";
}

export interface ImportPreviewCategory {
  destinationId: string | null;
  folder: string;
  name: string;
  names: string[];
}

export interface ImportPreview {
  categories: ImportPreviewCategory[];
  folder: string;
  missingFolders: { folder: string; torrents: number }[];
  running: boolean | null;
  storage: "database" | "folder";
  torrents: ImportPreviewTorrent[];
  unreadable: number;
}

export interface ImportReport {
  done: number;
  finished: boolean;
  found: number;
  imported: number;
  known: number;
  leftOut: number;
  notImported: Pick<ImportPreviewTorrent, "magnet" | "name" | "paths" | "reason" | "sourceId">[];
  stopped: boolean;
  total: number;
  unreadable: number;
}

export interface ImportStatus {
  failed: { id: string; name: string; reason: string }[];
  report: ImportReport | null;
  resumable: number;
  waiting: number;
}
