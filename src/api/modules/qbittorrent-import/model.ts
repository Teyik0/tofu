import * as v from "valibot";

const path = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(4096));

export const qbittorrentImportSchema = v.strictObject({
  folder: v.optional(path),
  replacements: v.pipe(v.array(v.strictObject({ from: path, to: path })), v.maxLength(50)),
});

export type QbittorrentImportInput = v.InferOutput<typeof qbittorrentImportSchema>;

export interface ImportPreviewTorrent {
  category: string | null;
  id: string;
  length: number;
  name: string;
  notes: string[];
  paths: string[];
  reason: string | null;
  savePath: string;
  verdict: "accepted" | "checked" | "refused";
}

export interface ImportPreviewCategory {
  destinationId: string | null;
  folder: string;
  name: string;
}

export interface ImportPreview {
  categories: ImportPreviewCategory[];
  folder: string;
  missingFolders: string[];
  running: boolean | null;
  storage: "database" | "folder";
  torrents: ImportPreviewTorrent[];
  unreadable: number;
}
