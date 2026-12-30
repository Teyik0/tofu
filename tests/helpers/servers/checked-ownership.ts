import { mock } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { ElysiaStatus } from "elysia";

import { instance } from "../../../src/api/lib/instance";
import type { EngineContext, Entry } from "../../../src/api/modules/torrents/helpers/entries";
import * as storage from "../../../src/api/modules/torrents/helpers/storage-paths";

const differencesPath = join(instance.dataDir, "ownership-differences");
const checksPath = join(instance.dataDir, "ownership-checks");
let checks = 0;
const createStoragePaths = storage.storagePaths;

type Paths = ReturnType<typeof createStoragePaths>;

function realFolder(folder: string) {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

function ownedPaths(files: { path: string }[]) {
  const [root, ...nested] = files[0]?.path.split("/") ?? [];
  const parts = root && nested.length > 0 ? [`${root}/.zigtorrent.parts`] : [];
  return [...files.map(({ path }) => path), ...parts];
}

const singleChanges: Record<string, (entry: Entry, entries: Map<string, Entry>) => void> = {
  "another canonical folder": (entry) => {
    if (entry.storageRoot) {
      entry.storageRoot = {
        ...entry.storageRoot,
        canonicalPath: join(instance.dataDir, "canonical"),
      };
    }
  },
  "another folder": ({ detail }) => {
    detail.savePath = instance.dataDir;
  },
  "files listed": ({ detail }) => {
    const others = detail.files.map((file) => ({ ...file, path: `${file.path}.new` }));
    detail.files = [...detail.files, ...others];
  },
  "files renamed": ({ detail }) => {
    detail.files = detail.files.map((file) => ({ ...file, path: `${file.path}.renamed` }));
  },
  "removed and added again": (entry, entries) => {
    entries.set(entry.detail.id, { ...entry });
  },
  "folder claimed or released": (entry) => {
    entry.storageClaimed = !entry.storageClaimed;
  },
  "move started": (entry) => {
    entry.otherClaim = { paths: ["Moved.mkv"], savePath: instance.dataDir };
  },
};

function checkedStoragePaths(ctx: EngineContext) {
  const index = createStoragePaths(ctx);
  const journals = new Map<string, { id: string; path: string }[]>();
  const listed = new Set<string>();
  let seenBefore = new Set<string>();
  let seenNow = new Set<string>();

  function owned(entry: Entry | undefined, entries: Map<string, Entry>) {
    if (!entry) {
      return "free";
    }
    return entries.get(entry.detail.id) === entry ? "owned" : "owned by a removed torrent";
  }

  function compare(name: string, known: string, rebuilt: string) {
    if (known !== rebuilt) {
      seenNow.add(`${name}: ${known} instead of ${rebuilt}`);
    }
  }

  function rebuild(context: EngineContext) {
    const rebuilt = createStoragePaths(context);
    for (const [id, files] of journals) {
      rebuilt.reserveJournal(id, files);
    }
    return rebuilt;
  }

  function listPaths(entries: Map<string, Entry>) {
    for (const { detail, otherClaim, storageRoot } of entries.values()) {
      const claims = [
        { paths: ownedPaths(detail.files), savePath: detail.savePath },
        ...(otherClaim ? [otherClaim] : []),
      ];
      for (const { paths, savePath } of claims) {
        for (const path of paths) {
          listed.add(resolve(savePath, path));
          listed.add(resolve(realFolder(savePath), path));
          listed.add(resolve(storageRoot?.canonicalPath ?? savePath, path));
        }
      }
    }
  }

  function check(name: string, context: EngineContext, paths: Paths) {
    const { entries } = context.state;
    listPaths(entries);
    const rebuilt = rebuild(context);
    const [library, rebuiltLibrary] = [paths.libraryFiles(), rebuilt.libraryFiles()];
    const [reserved, rebuiltReserved] = [paths, rebuilt].map(({ storageReservations }) =>
      storageReservations(new Set()),
    );
    for (const path of listed) {
      compare(
        `${name} library ${path}`,
        owned(library.get(path), entries),
        owned(rebuiltLibrary.get(path), entries),
      );
      compare(`${name} claim ${path}`, String(paths.claimed(path)), String(rebuilt.claimed(path)));
    }
    if (reserved instanceof ElysiaStatus || rebuiltReserved instanceof ElysiaStatus) {
      compare(
        `${name} reservations`,
        String(reserved instanceof ElysiaStatus),
        String(rebuiltReserved instanceof ElysiaStatus),
      );
      return;
    }
    if (!(reserved && rebuiltReserved)) {
      return;
    }
    for (const path of new Set([...listed, ...reserved.keys(), ...rebuiltReserved.keys()])) {
      compare(
        `${name} reserved ${path}`,
        owned(reserved.get(path), entries),
        owned(rebuiltReserved.get(path), entries),
      );
      compare(
        `${name} unconfirmed ${path}`,
        owned(reserved.unconfirmed(path), entries),
        owned(rebuiltReserved.unconfirmed(path), entries),
      );
    }
  }

  function copiedContext() {
    const entries = new Map(
      [...ctx.state.entries].map(([id, entry]) => [id, { ...entry, detail: { ...entry.detail } }]),
    );
    return { ...ctx, state: { ...ctx.state, entries } };
  }

  function checkReturningDrive() {
    const context = copiedContext();
    const [drive, volume] = [join(instance.dataDir, "drive"), join(instance.dataDir, "volume")];
    for (const entry of context.state.entries.values()) {
      entry.detail.savePath = join(drive, "library");
      entry.storageClaimed = false;
    }
    const paths = rebuild(context);
    writeFileSync(drive, "");
    check("before a drive returns", context, paths);
    rmSync(drive);
    mkdirSync(join(volume, "library"), { recursive: true });
    symlinkSync(volume, drive, "junction");
    check("after a drive returns", context, paths);
    rmSync(drive);
    rmSync(volume, { recursive: true });
  }

  function checkSingleChanges() {
    for (const [name, change] of Object.entries(singleChanges)) {
      const context = copiedContext();
      const { entries } = context.state;
      const paths = rebuild(context);
      check(`before ${name}`, context, paths);
      for (const entry of [...entries.values()]) {
        change(entry, entries);
        check(`after ${name}`, context, paths);
      }
    }
  }

  function checkTwice() {
    check("live", ctx, index);
    checkSingleChanges();
    checkReturningDrive();
    if (ctx.state.entries.size > 0) {
      checks += 1;
      writeFileSync(checksPath, String(checks));
    }
    const lasting = [...seenNow].filter((difference) => seenBefore.has(difference));
    if (lasting.length > 0) {
      appendFileSync(differencesPath, `${lasting.join("\n")}\n`);
    }
    seenBefore = seenNow;
    seenNow = new Set();
  }

  setInterval(checkTwice, 10).unref();
  return {
    ...index,
    releaseJournal(id: string) {
      journals.delete(id);
      index.releaseJournal(id);
    },
    reserveJournal(id: string, files: { id: string; path: string }[]) {
      journals.set(id, files);
      index.reserveJournal(id, files);
    },
  };
}

mock.module("../../../src/api/modules/torrents/helpers/storage-paths", () => ({
  ...storage,
  storagePaths: checkedStoragePaths,
}));
