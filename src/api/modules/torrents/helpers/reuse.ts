import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import { Effect } from "effect";

import { exactLstat, fileIdentity } from "./file-identity";
import { parseMetainfo } from "./metainfo";
import { ReadonlyStore } from "./readonly-store";

const drivePath = /^[a-z]:/iu;

/** Resolve each component without following symlinks, including the selected root. */
const inspect = (path: string) =>
  Effect.tryPromise({
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    try: () => exactLstat(path),
  });

export const inspectReuseFile = Effect.fn("Torrent.reuse.inspectFile")(function* (
  root: string,
  path: string,
) {
  const target = resolve(root, path);
  const within = relative(root, target);
  if (!within || within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) {
    return yield* Effect.fail(new Error("Choose files inside the selected source folder"));
  }
  let parent = resolve(root);
  const directory = yield* inspect(parent);
  if (directory.isSymbolicLink() || !directory.isDirectory()) {
    return yield* Effect.fail(new Error("Symbolic links are not supported for shared data"));
  }
  for (const part of within.split(sep)) {
    const component = join(parent, part);
    parent = component;
    const observed = yield* inspect(component);
    if (observed.isSymbolicLink()) {
      return yield* Effect.fail(new Error("Symbolic links are not supported for shared data"));
    }
  }
  const observed = yield* inspect(target);
  if (!observed.isFile()) {
    return yield* Effect.fail(new Error("The selected source is not a regular file"));
  }
  return {
    ...fileIdentity(observed),
    mtimeMs: observed.mtimeMs,
    path,
    size: observed.size,
  };
});

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Validate metadata and bounded source discovery before exposing a reusable file plan.
export const inspectReuse = Effect.fn("Torrent.reuse.inspect")(function* (
  encoded: string,
  directory: string,
  paths?: string[],
) {
  if (!isAbsolute(directory)) {
    return yield* Effect.fail(new Error("Choose an absolute source folder on this host"));
  }
  const parsed = yield* Effect.tryPromise(() => parseMetainfo(Buffer.from(encoded, "base64")));
  if (
    !(parsed.infoHash && parsed.files?.length && parsed.pieceLength && parsed.pieces?.length) ||
    parsed.files.length > 10_000
  ) {
    return yield* Effect.fail(
      new Error("Choose a BitTorrent v1 .torrent file containing at most 10,000 files"),
    );
  }
  let nextOffset = 0;
  for (const { length, offset } of parsed.files) {
    if (offset !== nextOffset) {
      return yield* Effect.fail(
        new Error("Existing files cannot be reused for a hybrid torrent with several files yet"),
      );
    }
    nextOffset += length;
  }
  // parse-torrent joins file paths with the platform separator ("\" on Windows). Rebuild them with
  // "/" from the raw components so a backslash inside a name still fails the unsafe-path check.
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const rawFiles: { path?: Uint8Array[]; "path.utf-8"?: Uint8Array[] }[] = parsed.info?.files ?? [];
  const torrentFiles = parsed.files.map((file, index) => {
    const parts = rawFiles[index]?.["path.utf-8"] ?? rawFiles[index]?.path ?? [];
    return {
      ...file,
      path: [parsed.name, ...parts.map((part) => decoder.decode(part))].join("/"),
    };
  });
  const insensitive = process.platform === "darwin" || process.platform === "win32";
  const targets = new Set<string>();
  let totalLength = 0;
  for (const file of torrentFiles) {
    const { path } = file;
    if (
      isAbsolute(path) ||
      drivePath.test(path) ||
      path.length > 4096 ||
      path.includes("\\") ||
      path.includes("\0") ||
      path.split("/").some((part) => !part || part === "." || part === "..") ||
      !Number.isSafeInteger(file.length) ||
      file.length < 0
    ) {
      return yield* Effect.fail(new Error("The torrent contains an unsafe file path or length"));
    }
    const key = insensitive ? path.normalize("NFC").toLowerCase() : path;
    if (targets.has(key)) {
      return yield* Effect.fail(new Error("The torrent contains colliding file paths"));
    }
    targets.add(key);
    totalLength += file.length;
  }
  for (const path of targets) {
    const parts = path.split("/");
    parts.pop();
    while (parts.length) {
      if (targets.has(parts.join("/"))) {
        return yield* Effect.fail(new Error("The torrent contains colliding files and folders"));
      }
      parts.pop();
    }
  }
  if (
    !Number.isSafeInteger(totalLength) ||
    totalLength <= 0 ||
    totalLength !== parsed.length ||
    !Number.isSafeInteger(parsed.pieceLength) ||
    parsed.pieceLength > 67_108_864 ||
    parsed.pieces.length !== Math.ceil(totalLength / parsed.pieceLength)
  ) {
    return yield* Effect.fail(new Error("The torrent contains unsupported piece metadata"));
  }
  const selected = paths ? [...paths] : [];
  if (!paths) {
    const pending = [""];
    let visited = 0;
    while (pending.length) {
      const folder = pending.pop();
      if (folder === undefined) {
        break;
      }
      const entries = yield* Effect.tryPromise(() =>
        readdir(join(directory, folder), { withFileTypes: true }),
      );
      for (const entry of entries) {
        visited += 1;
        if (visited > 10_000) {
          return yield* Effect.fail(
            new Error("Select a smaller source folder (at most 10,000 entries)"),
          );
        }
        const path = folder ? `${folder}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) {
          continue;
        }
        if (entry.isDirectory()) {
          pending.push(path);
        } else if (entry.isFile()) {
          selected.push(path);
        }
      }
    }
  }
  const sources: Effect.Success<ReturnType<typeof inspectReuseFile>>[] = [];
  for (const path of selected) {
    sources.push(yield* inspectReuseFile(directory, path));
  }
  let candidateCount = 0;
  const bySize = new Map<number, string[]>();
  for (const source of sources) {
    const group = bySize.get(source.size) ?? [];
    group.push(source.path);
    bySize.set(source.size, group);
  }
  const files = torrentFiles.map((file, index) => {
    const candidates = bySize.get(file.length) ?? [];
    candidateCount += candidates.length;
    const exact = candidates.filter((path) => path === file.path || basename(path) === file.name);
    let suggested = "";
    if (exact.length === 1) {
      suggested = exact[0] ?? "";
    } else if (candidates.length === 1) {
      suggested = candidates[0] ?? "";
    }
    return {
      candidates,
      index,
      length: file.length,
      path: file.path,
      suggested,
    };
  });
  if (candidateCount > 100_000) {
    return yield* Effect.fail(
      new Error("Too many ambiguous files; select a smaller source folder"),
    );
  }
  return {
    files,
    id: parsed.infoHash,
    name: parsed.name ?? parsed.infoHash,
    parsed: {
      ...parsed,
      files: torrentFiles,
      length: totalLength,
      pieceLength: parsed.pieceLength,
      pieces: parsed.pieces,
    },
    sources,
  };
});

export const verifyReuse = Effect.fn("Torrent.reuse.verify")(function* (
  root: string,
  parsed: Effect.Success<ReturnType<typeof inspectReuse>>["parsed"],
  cancelled: () => boolean,
  progress: (verified: number, total: number) => void,
) {
  const { pieceLength, pieces, length } = parsed;
  let fileOffset = 0;
  const files = parsed.files.map((file) => {
    const next = { ...file, offset: fileOffset };
    fileOffset += file.length;
    return next;
  });
  const store = yield* Effect.acquireRelease(
    Effect.sync(() => new ReadonlyStore(pieceLength, { files, length, path: root })),
    (resource) =>
      Effect.promise(
        () =>
          new Promise<void>((done, fail) =>
            resource.close((error) => (error ? fail(error) : done())),
          ),
      ),
  );
  for (let index = 0; index < pieces.length; index += 1) {
    const hash = createHash("sha1");
    const size = Math.min(pieceLength, length - index * pieceLength);
    for (let from = 0; from < size; from += 1_048_576) {
      if (cancelled()) {
        return false;
      }
      const bytes = yield* Effect.tryPromise(
        () =>
          new Promise<Buffer>((done, reject) => {
            store.get(
              index,
              { length: Math.min(1_048_576, size - from), offset: from },
              (error, data) => {
                if (error || !data) {
                  reject(error ?? new Error("Unable to read shared data"));
                } else {
                  done(data);
                }
              },
            );
          }),
      );
      hash.update(bytes);
    }
    if (hash.digest("hex") !== pieces[index]) {
      return yield* Effect.fail(
        new Error(`Source data does not match torrent piece ${index + 1}; no repair was started`),
      );
    }
    progress(index + 1, pieces.length);
  }
  return !cancelled();
});
