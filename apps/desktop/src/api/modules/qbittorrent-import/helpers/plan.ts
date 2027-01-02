import type { Stats } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { isAbsolute, posix } from "node:path";

import { Effect, Result } from "effect";
import { ElysiaStatus } from "elysia";

import type { Metainfo } from "../../torrents/helpers/metainfo";
import { hasPadding, invalidMetainfo, parseMetainfo } from "../../torrents/helpers/metainfo";
import { foldedPath, storagePath } from "../../torrents/helpers/storage-paths";
import type { ImportPreviewTorrent, QbittorrentImportInput } from "../model";
import type { ResumedTorrent } from "./resume";
import { everyPiece } from "./resume";

type Replacement = QbittorrentImportInput["replacements"][number];

const windowsPath = /^(?:[a-z]:|\/\/)/iu;
const incompleteSuffix = ".!qB";
const dateTolerance = 60_000;
const listedPaths = 20;
export const knownTorrent = "This torrent is already in your library.";
export const missingFolder = "The download folder was not found. Say where it is now.";

export interface PlannedFile {
  local: string;
  original: string;
  priority: ResumedTorrent["filePriorities"][number];
  size: number;
}

export interface ImportPlan {
  complete: boolean;
  files: PlannedFile[];
  parsed: Metainfo | null;
  preview: ImportPreviewTorrent;
  torrent: ResumedTorrent;
}

function forward(path: string) {
  return path.replaceAll("\\", "/");
}

function trimmed(path: string) {
  const folder = forward(path);
  return folder.length > 1 && folder.endsWith("/") ? folder.slice(0, -1) : folder;
}

function within(path: string, folder: string) {
  const [one, other] = windowsPath.test(folder)
    ? [path.toLowerCase(), folder.toLowerCase()]
    : [path, folder];
  return one === other || one.startsWith(other.endsWith("/") ? other : `${other}/`);
}
export function replacedFolder(path: string, replacements: Replacement[]) {
  const folder = trimmed(path);
  const [longest] = replacements
    .map(({ from, to }) => ({ from: trimmed(from), to: trimmed(to) }))
    .filter(({ from }) => within(folder, from))
    .sort((first, second) => second.from.length - first.from.length);
  return longest ? posix.join(longest.to, folder.slice(longest.from.length)) : folder;
}

function plannedFiles(torrent: ResumedTorrent, parsed: Metainfo): PlannedFile[] {
  return (parsed.files ?? []).flatMap((file, index) => {
    if (hasPadding(parsed, index)) {
      return [];
    }
    const position = parsed.hybrid?.positions[index] ?? index;
    const original = forward(file.path);
    return [
      {
        local: forward(torrent.mappedFiles[position] || original),
        original,
        priority: torrent.filePriorities[position] ?? "normal",
        size: file.length,
      },
    ];
  });
}
function sharesOneFolder(parsed: Metainfo, files: PlannedFile[]) {
  const roots = new Set(files.map(({ local }) => local.split("/")[0]));
  return (
    !(parsed.info && "files" in parsed.info) ||
    (roots.size === 1 && files.every(({ local }) => local.includes("/")))
  );
}

async function fileState(savePath: string, file: PlannedFile) {
  const state = await Effect.runPromise(
    Effect.result(
      Effect.tryPromise({
        catch: (cause) => cause,
        try: async () => {
          const path = storagePath(savePath, file.local);
          return path instanceof ElysiaStatus ? path : await lstat(path);
        },
      }),
    ),
  );
  if (Result.isSuccess(state)) {
    return { file, state: state.success };
  }
  const { failure } = state;
  const missing = failure instanceof Error && "code" in failure && failure.code === "ENOENT";
  return { file, state: missing ? ("missing" as const) : ("unreadable" as const) };
}

type FileState = Awaited<ReturnType<typeof fileState>>;

function hasStats(item: FileState): item is { file: PlannedFile; state: Stats } {
  return !(typeof item.state === "string" || item.state instanceof ElysiaStatus);
}

const finalFolder = Effect.fn("QbittorrentImport.finalFolder")(function* (
  torrent: ResumedTorrent,
  {
    complete,
    replacements,
    savePath,
  }: { complete: boolean; replacements: Replacement[]; savePath: string },
) {
  const chosen = torrent.finalPath && replacedFolder(torrent.finalPath, replacements);
  if (complete || (chosen && foldedPath(chosen) === foldedPath(savePath))) {
    return { finalPath: savePath, notes: [] };
  }
  const stays = `Stays in ${savePath} after it finishes`;
  if (!(chosen && isAbsolute(chosen))) {
    return { finalPath: null, notes: [`${stays}.`] };
  }
  const found = yield* Effect.result(Effect.tryPromise(() => stat(chosen)));
  return Result.isSuccess(found) && found.success.isDirectory()
    ? { finalPath: chosen, notes: [`Moves to ${chosen} after it finishes.`] }
    : { finalPath: null, notes: [`${stays}: ${chosen} was not found.`] };
});

function refusedFiles(states: FileState[], complete: boolean) {
  const named = (reason: string, items: FileState[]) =>
    items.length ? { paths: items.map(({ file }) => file.local), reason } : null;
  return (
    named(
      "These files are outside the download folder or behind a symbolic link.",
      states.filter(({ state }) => state instanceof ElysiaStatus),
    ) ??
    named(
      "These files cannot be read.",
      states.filter(
        (item) => item.state === "unreadable" || (hasStats(item) && !item.state.isFile()),
      ),
    ) ??
    named(
      "qBittorrent has not finished these files. Finish or remove them there first.",
      states.filter(({ file }) => file.local.endsWith(incompleteSuffix)),
    ) ??
    named(
      "These files are missing.",
      states.filter(
        ({ file, state }) => complete && file.priority !== "skip" && state === "missing",
      ),
    ) ??
    named(
      "These files do not have the size that the torrent expects.",
      states.filter(
        (item) =>
          hasStats(item) &&
          (item.state.size > item.file.size ||
            (complete && item.file.priority !== "skip" && item.state.size !== item.file.size)),
      ),
    )
  );
}

function checkedFirst(
  { completedAt }: ResumedTorrent,
  files: PlannedFile[],
  { complete, states }: { complete: boolean; states: FileState[] },
) {
  if (!complete) {
    return "The download is not finished: its files are checked first.";
  }
  if (files.some(({ priority }) => priority === "skip")) {
    return "Some files were skipped: the others are checked first.";
  }
  if (completedAt === null) {
    return "qBittorrent did not record when this download finished: its files are checked first.";
  }
  const changed = states
    .filter(hasStats)
    .some(({ state }) => state.mtimeMs > completedAt + dateTolerance);
  return changed ? "Files changed after the download finished: they are checked first." : null;
}

function matches({ id }: ResumedTorrent, { infoHash, infoHashV2 }: Metainfo) {
  return infoHash === id || infoHashV2?.slice(0, 40) === id;
}

export const planImport = Effect.fn("QbittorrentImport.plan")(function* (
  torrent: ResumedTorrent,
  context: { known: (id: string) => boolean; replacements: Replacement[] },
) {
  const savePath = replacedFolder(torrent.savePath, context.replacements);
  const plan: ImportPlan = {
    complete: false,
    files: [],
    parsed: null,
    preview: {
      category: torrent.category,
      finalPath: null,
      id: torrent.id,
      length: 0,
      magnet: torrent.metadata ? null : torrent.magnet,
      name: torrent.name ?? torrent.id,
      notes: torrent.notes,
      originalPath: trimmed(torrent.savePath),
      paths: [],
      reason: null,
      savePath,
      sourceId: torrent.id,
      stopped: torrent.stopped,
      verdict: "accepted",
    },
    torrent,
  };
  const refused = (why: string, paths: string[] = []): ImportPlan => ({
    ...plan,
    preview: {
      ...plan.preview,
      paths: paths.slice(0, listedPaths),
      reason: why,
      verdict: "refused",
    },
  });
  const { metadata } = torrent;
  if (!metadata) {
    return refused(
      "qBittorrent has no metadata for this torrent yet. Copy its magnet link, which names no tracker, and add it in Tofu.",
    );
  }
  const parsed = yield* Effect.result(
    Effect.tryPromise({ catch: (cause) => cause, try: () => parseMetainfo(metadata) }),
  );
  if (Result.isFailure(parsed)) {
    return refused(invalidMetainfo(parsed.failure).response.detail);
  }
  if (!matches(torrent, parsed.success)) {
    return refused("The resume data belongs to another torrent.");
  }
  plan.parsed = parsed.success;
  const files = plannedFiles(torrent, parsed.success);
  plan.preview.id = parsed.success.infoHash;
  plan.preview.length = files.reduce((total, { size }) => total + size, 0);
  plan.preview.name = torrent.name ?? parsed.success.name ?? torrent.id;
  if (context.known(plan.preview.id)) {
    return refused(knownTorrent);
  }
  if (!isAbsolute(savePath) || (process.platform === "win32" && savePath.startsWith("/"))) {
    return refused(missingFolder);
  }
  const found = yield* Effect.result(Effect.tryPromise(() => stat(savePath)));
  if (Result.isFailure(found) || !found.success.isDirectory()) {
    return refused(missingFolder);
  }
  plan.files = files;
  if (!sharesOneFolder(parsed.success, plan.files)) {
    return refused("The files of this torrent are not in one folder of their own.");
  }
  if (new Set(files.map(({ local }) => foldedPath(local))).size < files.length) {
    return refused("Two files of this torrent have the same name.");
  }
  const states = yield* Effect.forEach(
    plan.files,
    (file) => Effect.promise(() => fileState(savePath, file)),
    { concurrency: 16 },
  );
  plan.complete = everyPiece(torrent, parsed.success.pieces?.length ?? 0);
  const { complete } = plan;
  const padded = files.length < (parsed.success.files?.length ?? 0);
  if (padded && !complete) {
    return refused(
      "Tofu cannot finish a torrent with padding files yet. Finish it in qBittorrent first, then import it.",
    );
  }
  const problem = refusedFiles(states, complete);
  if (problem) {
    return refused(problem.reason, problem.paths);
  }
  const final = yield* finalFolder(torrent, {
    complete,
    replacements: context.replacements,
    savePath,
  });
  plan.preview.finalPath = final.finalPath;
  plan.preview.notes = [...torrent.notes, ...final.notes];
  const reason = checkedFirst(torrent, plan.files, { complete, states });
  plan.preview.reason = reason;
  plan.preview.verdict = reason === null ? "accepted" : "checked";
  return plan;
});
