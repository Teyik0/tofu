import { TorrentClient } from "../../torrents/service";
import "@teyik0/furin/server-only";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { eq } from "drizzle-orm";
import { Context, Effect, Layer, Result } from "effect";
import { problem } from "elysia";

import { storageRoots } from "../../../../db/schema";
import { Database } from "../../../lib/db";

export class StorageRoots extends Context.Service<StorageRoots, Effect.Success<typeof make>>()(
  "tofu/storage-roots",
) {}

const PATH_SEGMENTS = /[\\/]+/u;
const WINDOWS_DRIVE = /^[a-z]:/iu;

function within(path: string, root: string) {
  const offset = relative(root, path);
  return offset === "" || !(isAbsolute(offset) || offset === ".." || offset.startsWith(`..${sep}`));
}

/** Real path of `path`, resolving the nearest existing ancestor so new folders can be checked. */
const canonical = Effect.fnUntraced(function* (path: string): Effect.fn.Return<string, unknown> {
  const result = yield* Effect.result(
    Effect.tryPromise({ catch: (cause) => cause, try: () => realpath(path) }),
  );
  if (Result.isSuccess(result)) {
    return result.success;
  }
  const error = result.failure;
  const parent = dirname(path);
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || parent === path) {
    return yield* Effect.fail(error);
  }
  return join(yield* canonical(parent), basename(path));
});

/**
 * Host folders beneath which remote administrators may place downloads. Only the owner edits
 * the list; every remote path is canonicalized so `..` and symbolic links cannot escape it.
 */
const make = Effect.gen(function* () {
  const db = yield* Database;
  const torrents = yield* TorrentClient;

  function serviceList() {
    const roots = db.select().from(storageRoots).all();
    if (roots.length > 0) {
      return roots;
    }
    db.insert(storageRoots)
      .values({
        createdAt: Date.now(),
        id: crypto.randomUUID(),
        name: "Downloads",
        path: resolve(torrents.settings().downloadPath),
      })
      .onConflictDoNothing()
      .run();
    return db.select().from(storageRoots).all();
  }
  const serviceAdd = Effect.fn("StorageRoots.add")(function* (name: string, path: string) {
    if (!isAbsolute(path)) {
      return problem(400, { detail: "Enter an absolute folder path" });
    }
    const label = name.trim();
    if (!label) {
      return problem(400, { detail: "Enter a name for this storage location" });
    }
    const created = yield* Effect.result(
      Effect.tryPromise({
        catch: (error) => error,
        try: async () => {
          await mkdir(path, { recursive: true });
          return await realpath(path);
        },
      }),
    );
    if (Result.isFailure(created)) {
      return problem(400, {
        detail: `This folder cannot be used: ${created.failure instanceof Error ? created.failure.message : String(created.failure)}`,
      });
    }
    const real = created.success;
    if (serviceList().some((existing) => existing.path === real)) {
      return problem(409, { detail: "This folder is already a storage location" });
    }
    const root = { createdAt: Date.now(), id: crypto.randomUUID(), name: label, path: real };
    db.insert(storageRoots).values(root).run();
    return root;
  });
  function serviceRemove(id: string) {
    const roots = serviceList();
    if (!roots.some((root) => root.id === id)) {
      return problem(404, { detail: "Storage location not found" });
    }
    if (roots.length === 1) {
      return problem(409, { detail: "Keep at least one storage location" });
    }
    db.delete(storageRoots).where(eq(storageRoots.id, id)).run();
    return { removed: id };
  }
  const serviceResolveFolder = Effect.fn("StorageRoots.resolveFolder")(function* (
    rootId: string,
    folder: string,
  ) {
    const root = serviceList().find((candidate) => candidate.id === rootId);
    if (!root) {
      return problem(404, { detail: "Storage location not found" });
    }
    const segments = folder.split(PATH_SEGMENTS).filter(Boolean);
    if (
      isAbsolute(folder) ||
      WINDOWS_DRIVE.test(folder) ||
      folder.startsWith("\\") ||
      segments.some((segment) => segment === "." || segment === ".." || segment.includes("\0"))
    ) {
      return problem(400, { detail: "Enter a folder name inside the storage location" });
    }
    const path = join(root.path, ...segments);
    const allowed = yield* Effect.result(
      Effect.gen(function* () {
        const canonicalRoot = yield* canonical(root.path);
        return within(yield* canonical(path), canonicalRoot) && (yield* serviceContains(path));
      }),
    );
    if (Result.isFailure(allowed)) {
      return problem(400, {
        detail: `This folder cannot be used: ${allowed.failure instanceof Error ? allowed.failure.message : String(allowed.failure)}`,
      });
    }
    if (!allowed.success) {
      return problem(403, { detail: "This folder is outside the server's storage locations" });
    }
    return path;
  });
  const serviceContains = Effect.fn("StorageRoots.contains")(function* (path: string) {
    if (!isAbsolute(path)) {
      return false;
    }
    const target = resolve(path);
    const allowed = serviceList();
    if (target.startsWith("\\\\") && !allowed.some((root) => within(target, root.path))) {
      return false;
    }
    const real = yield* canonical(target);
    const roots = yield* Effect.all(
      allowed.map((root) => canonical(root.path)),
      { concurrency: "unbounded" },
    );
    if (!roots.some((root) => within(real, root))) {
      return false;
    }
    // A dangling symbolic link at the target would be followed when the folder is created.
    const info = yield* Effect.result(
      Effect.tryPromise({ catch: (error) => error, try: () => lstat(target) }),
    );
    if (Result.isFailure(info)) {
      return (
        info.failure instanceof Error && "code" in info.failure && info.failure.code === "ENOENT"
      );
    }
    return !info.success.isSymbolicLink();
  });

  return {
    add: serviceAdd,
    contains: serviceContains,
    list: serviceList,
    remove: serviceRemove,
    resolveFolder: serviceResolveFolder,
  };
});

export const storageRootsLayer = Layer.effect(StorageRoots, make);
