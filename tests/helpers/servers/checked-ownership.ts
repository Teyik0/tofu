import { mock } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { ElysiaStatus } from "elysia";

import { instance } from "../../../src/api/lib/instance";
import type { EngineContext, Entry } from "../../../src/api/modules/torrents/helpers/entries";
import * as storage from "../../../src/api/modules/torrents/helpers/storage-paths";

const differencesPath = join(instance.dataDir, "ownership-differences");
const checksPath = join(instance.dataDir, "ownership-checks");
let checks = 0;
const createStoragePaths = storage.storagePaths;

type Paths = ReturnType<typeof createStoragePaths>;

function claimsOf({ detail, otherClaim, storageClaimed }: Entry) {
  return [
    ...(otherClaim ? [{ ...otherClaim, held: true }] : []),
    {
      held: storageClaimed,
      paths: detail.files.map(({ path }) => path),
      savePath: detail.savePath,
    },
  ];
}

function realFolder(folder: string) {
  try {
    return realpathSync.native(folder);
  } catch {
    return folder;
  }
}

function keyOf(reserved: storage.StorageReservations, savePath: string, path: string) {
  try {
    return [String(reserved.key(savePath, path))];
  } catch {
    return [];
  }
}

function ownedPaths(files: { path: string }[]) {
  const [root, ...nested] = files[0]?.path.split("/") ?? [];
  const parts = root && nested.length > 0 ? [`${root}/.zigtorrent.parts`] : [];
  return [...files.map(({ path }) => path), ...parts];
}

function listFromParent(entry: Entry, entries: Map<string, Entry>) {
  const { detail } = entry;
  const id = [...detail.id].reverse().join("");
  const folder = basename(detail.savePath);
  entries.set(id, {
    ...entry,
    detail: {
      ...detail,
      files: detail.files.map((file) => ({ ...file, path: `${folder}/${file.path}` })),
      id,
      savePath: dirname(detail.savePath),
    },
    storageClaimed: !entry.storageClaimed,
    storageRoot: null,
  });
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
  "listed from the parent folder too": listFromParent,
  "move started": (entry) => {
    entry.otherClaim = { paths: ["Moved.mkv"], savePath: instance.dataDir };
  },
};

function checkedStoragePaths(ctx: EngineContext) {
  const index = createStoragePaths(ctx);
  const journals = new Map<string, { id: string; path: string }[]>();
  const seenPaths = new Set<string>();
  let seenBefore = new Set<string>();
  let seenNow = new Set<string>();

  function owned(entry: Entry | undefined, entries: Map<string, Entry>) {
    if (!entry) {
      return "free";
    }
    const { id } = entry.detail;
    return entries.get(id) === entry ? id : `${id}, which is removed`;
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

  function listPaths(entries: Map<string, Entry>, listed: Set<string>) {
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

  function check(name: string, context: EngineContext, paths: Paths, listed = new Set(seenPaths)) {
    const { entries } = context.state;
    listPaths(entries, listed);
    const rebuilt = rebuild(context);
    const [library, rebuiltLibrary] = [paths.libraryFiles(), rebuilt.libraryFiles()];
    for (const path of listed) {
      compare(
        `${name} library ${path}`,
        owned(library.get(path), entries),
        owned(rebuiltLibrary.get(path), entries),
      );
      compare(`${name} claim ${path}`, String(paths.claimed(path)), String(rebuilt.claimed(path)));
    }
    expectLibraryOwners(name, entries, library);
    const [reserved, rebuiltReserved] = [paths, rebuilt].map((known) =>
      known.storageReservations(new Set()),
    );
    if (
      !(reserved && rebuiltReserved) ||
      reserved instanceof ElysiaStatus ||
      rebuiltReserved instanceof ElysiaStatus
    ) {
      compare(
        `${name} reservations`,
        String(reserved instanceof ElysiaStatus),
        String(rebuiltReserved instanceof ElysiaStatus),
      );
      return;
    }
    compareReservations(name, entries, { listed, rebuilt: rebuiltReserved, reserved });
    for (const excluded of [[], ...[...entries.values()].map((entry) => [entry])]) {
      const others = new Set(excluded);
      const remaining = paths.storageReservations(others);
      const without = [name, ...excluded.map(({ detail }) => `without ${detail.id}`)].join(" ");
      if (!(remaining instanceof ElysiaStatus)) {
        expectReservedOwners(without, entries, others, remaining);
      }
    }
  }

  function compareReservations(
    name: string,
    entries: Map<string, Entry>,
    {
      listed,
      rebuilt,
      reserved,
    }: {
      listed: Set<string>;
      rebuilt: storage.StorageReservations;
      reserved: storage.StorageReservations;
    },
  ) {
    for (const path of new Set([...listed, ...reserved.keys(), ...rebuilt.keys()])) {
      compare(
        `${name} reserved ${path}`,
        owned(reserved.get(path), entries),
        owned(rebuilt.get(path), entries),
      );
      compare(
        `${name} unconfirmed ${path}`,
        owned(reserved.unconfirmed(path), entries),
        owned(rebuilt.unconfirmed(path), entries),
      );
    }
  }

  function expectLibraryOwners(
    name: string,
    entries: Map<string, Entry>,
    library: ReturnType<Paths["libraryFiles"]>,
  ) {
    const lists = [...entries.values()].map((entry) => ({
      entry,
      paths: new Set(
        claimsOf(entry).flatMap(({ paths, savePath }) =>
          [savePath, realFolder(savePath), entry.storageRoot?.canonicalPath ?? savePath].flatMap(
            (folder) => paths.map((path) => resolve(folder, path)),
          ),
        ),
      ),
    }));
    for (const { detail } of entries.values()) {
      for (const path of detail.files.map((file) => resolve(detail.savePath, file.path))) {
        const listing = lists.filter(({ paths }) => paths.has(path)).map(({ entry }) => entry);
        const expected = listing.findLast((entry) => entry.storageClaimed) ?? listing[0];
        compare(
          `${name} expected in the library ${path}`,
          owned(library.get(path), entries),
          owned(expected, entries),
        );
      }
    }
  }

  function expectReservedOwners(
    name: string,
    entries: Map<string, Entry>,
    excluded: Set<Entry>,
    reserved: storage.StorageReservations,
  ) {
    if (journals.size > 0) {
      return;
    }
    const lists = [...entries.values()].flatMap((entry) =>
      claimsOf(entry).map(({ held, paths, savePath }) => ({
        entry,
        held,
        keys: new Set(paths.flatMap((path) => keyOf(reserved, savePath, path))),
      })),
    );
    for (const key of new Set(lists.flatMap(({ keys }) => [...keys]))) {
      const listing = lists.filter(({ entry, keys }) => keys.has(key) && !excluded.has(entry));
      const holders = listing.filter(({ held }) => held);
      const owner = reserved.get(key);
      const accepted =
        holders.length === listing.length
          ? holders.slice(-1)
          : [...listing, ...(holders.length > 0 ? [] : [{ entry: undefined }])];
      if (!accepted.some(({ entry }) => entry === owner) && (owner || accepted.length > 0)) {
        compare(
          `${name} expected ${key}`,
          owned(owner, entries),
          accepted.map(({ entry }) => owned(entry, entries)).join(" or ") || "free",
        );
      }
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

  function checkLinkLeadingElsewhere() {
    const context = copiedContext();
    const link = join(instance.dataDir, "link");
    const folders = ["first", "second"].map((name) => join(instance.dataDir, name));
    for (const folder of folders) {
      mkdirSync(join(folder, "library"), { recursive: true });
    }
    const [first = "", second = ""] = folders;
    symlinkSync(first, link, "junction");
    for (const entry of context.state.entries.values()) {
      entry.detail.savePath = join(link, "library");
    }
    const paths = rebuild(context);
    check("before a link leads elsewhere", context, paths);
    rmSync(link);
    symlinkSync(second, link, "junction");
    check("after a link leads elsewhere", context, paths);
    rmSync(link);
    for (const folder of folders) {
      rmSync(folder, { recursive: true });
    }
  }

  function checkLibraryOrder(claimed: boolean) {
    const context = copiedContext();
    const { entries } = context.state;
    const originals = [...entries.values()];
    for (const entry of originals) {
      listFromParent(entry, entries);
    }
    for (const entry of entries.values()) {
      entry.storageClaimed = claimed;
    }
    const paths = rebuild(context);
    check("before a torrent leaves a shared folder", context, paths);
    for (const { detail } of originals) {
      const { savePath } = detail;
      detail.savePath = instance.dataDir;
      check("after a torrent left a shared folder", context, paths);
      detail.savePath = savePath;
      check("after a torrent returned to a shared folder", context, paths);
    }
  }

  function checkSingleChange(name: string, change: (typeof singleChanges)[string]) {
    const context = copiedContext();
    const { entries } = context.state;
    const paths = rebuild(context);
    check(`before ${name}`, context, paths);
    for (const entry of [...entries.values()]) {
      change(entry, entries);
      check(`after ${name}`, context, paths);
    }
  }

  const situations = [
    () => check("live", ctx, index, seenPaths),
    ...Object.entries(singleChanges).map(
      ([name, change]) =>
        () =>
          checkSingleChange(name, change),
    ),
    checkReturningDrive,
    checkLinkLeadingElsewhere,
    () => checkLibraryOrder(true),
    () => checkLibraryOrder(false),
  ];
  let next = 0;

  function checkNext() {
    situations[next]?.();
    next = (next + 1) % situations.length;
    if (next > 0) {
      return;
    }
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

  setInterval(checkNext, 10).unref();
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
