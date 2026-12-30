import { expect, test } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { paddedV1, versionedPeer } from "../helpers/hybrid-peer";
import {
  completedSeconds,
  contents,
  finished,
  pieceLength,
  resumeDatabase,
  resumeFolder,
  runningProgram,
  saved,
  sources,
} from "../helpers/qbittorrent";

test("a preview says what happens to each qBittorrent torrent and changes nothing", async () => {
  const source = await sources([
    "Complete.mkv",
    "Original.mkv",
    "Touched.mkv",
    "Undated.mkv",
    "Partial.mkv",
    "Short.mkv",
    "Missing.mkv",
    "Unfinished.mkv",
    "Outside.mkv",
    "Library.mkv",
  ]);
  const complete = source("Complete.mkv");
  const renamed = source("Original.mkv");
  const touched = source("Touched.mkv");
  const undated = source("Undated.mkv");
  const partial = source("Partial.mkv");
  const short = source("Short.mkv");
  const missing = source("Missing.mkv");
  const unfinished = source("Unfinished.mkv");
  const outside = source("Outside.mkv");
  const library = source("Library.mkv");
  await using app = await application();
  const media = join(app.directory, "media");
  await Promise.all([
    finished(join(media, "Complete.mkv"), complete.bytes),
    finished(join(media, "Films/New name.mkv"), renamed.bytes),
    finished(join(media, "Touched.mkv"), touched.bytes, completedSeconds + 3600),
    finished(join(media, "Undated.mkv"), undated.bytes),
    finished(join(media, "Partial.mkv"), partial.bytes.subarray(0, pieceLength)),
    finished(join(media, "Short.mkv"), short.bytes.subarray(0, pieceLength)),
    finished(join(media, "Unfinished.mkv.!qB"), unfinished.bytes.subarray(0, pieceLength)),
  ]);
  const profile = join(app.directory, "qBittorrent");
  const pieces = Buffer.from([1, 0, 0]);
  const magnetId = "a".repeat(40);
  await resumeFolder(profile, [
    saved(complete, {
      "qBt-category": "films",
      "qBt-ratioLimit": 1500,
      "qBt-shareLimitAction": "Remove",
      "qBt-tags": ["été", "4K"],
    }),
    saved(renamed, {
      mapped_files: ["Films/New name.mkv"],
      "qBt-category": "anime",
      "qBt-name": "My name",
    }),
    saved(touched, { "qBt-category": "films" }),
    saved(undated, { completed_time: 0 }),
    saved(partial, { pieces }),
    saved(short, { "qBt-category": "refused only" }),
    saved(missing),
    saved(unfinished, { mapped_files: ["Unfinished.mkv.!qB"], pieces }),
    saved(outside, { mapped_files: ["../Outside.mkv"] }),
    saved(library),
    { id: magnetId, pieces: 0, savePath: "/downloads", torrentFile: null },
  ]);
  await Bun.write(join(profile, "BT_backup", `${"b".repeat(40)}.fastresume`), "d1:ali5");
  const { client } = await app.start();
  success(await client.torrents.file.post({ file: library.file, paused: "true" }));
  const anime = success(
    await client.destinations.post({ downloadPath: join(app.directory, "anime"), name: "Anime" }),
  );
  const before = [await contents(profile), await contents(media)];

  const preview = success(
    await client.imports.qbittorrent.preview.post({
      folder: profile,
      replacements: [{ from: "/downloads/", to: media }],
    }),
  );
  expect(preview).toMatchObject({
    categories: [
      { destinationId: null, folder: media.replaceAll("\\", "/"), name: "films", names: ["films"] },
      { destinationId: anime.id, folder: anime.downloadPath, name: "Anime", names: ["anime"] },
    ],
    missingFolders: [],
    storage: "folder",
    unreadable: 1,
  });
  expect(preview.torrents.map(({ id, verdict }) => [id, verdict])).toEqual([
    [complete.id, "accepted"],
    [renamed.id, "accepted"],
    [touched.id, "checked"],
    [undated.id, "checked"],
    [partial.id, "checked"],
    [short.id, "refused"],
    [missing.id, "refused"],
    [unfinished.id, "refused"],
    [outside.id, "refused"],
    [library.id, "refused"],
    [magnetId, "refused"],
  ]);
  const [first, second, ...others] = preview.torrents;
  expect(first).toMatchObject({
    category: "films",
    length: complete.bytes.length,
    name: "Complete.mkv",
    notes: [
      "Tofu stops this torrent at its seeding limit instead of removing or super seeding it.",
    ],
    reason: null,
  });
  expect(second?.name).toBe("My name");
  expect(others.map(({ paths, reason }) => [reason, paths])).toEqual([
    ["Files changed after the download finished: they are checked first.", []],
    ["qBittorrent did not record when this download finished: its files are checked first.", []],
    ["The download is not finished: its files are checked first.", []],
    ["These files do not have the size that the torrent expects.", ["Short.mkv"]],
    ["These files are missing.", ["Missing.mkv"]],
    [
      "qBittorrent has not finished these files. Finish or remove them there first.",
      ["Unfinished.mkv.!qB"],
    ],
    ["These files are outside the download folder or behind a symbolic link.", ["../Outside.mkv"]],
    ["This torrent is already in your library.", []],
    [
      "qBittorrent has no metadata for this torrent yet. Copy its magnet link, which names no tracker, and add it in Tofu.",
      [],
    ],
  ]);

  const elsewhere = success(
    await client.imports.qbittorrent.preview.post({ folder: profile, replacements: [] }),
  );
  expect(elsewhere.missingFolders).toEqual([{ folder: "/downloads", torrents: 9 }]);
  expect(elsewhere.torrents.every(({ verdict }) => verdict !== "accepted")).toBe(true);
  expect([await contents(profile), await contents(media)]).toEqual(before);
  expect(success(await client.state.get()).torrents).toHaveLength(1);
});

test("a preview names each missing folder once, with its torrents", async () => {
  const source = await sources(["Film.mkv", "Show.mkv", "Song.flac", "Here.mkv"]);
  await using app = await application();
  const media = join(app.directory, "media");
  await finished(join(media, "Here.mkv"), source("Here.mkv").bytes);
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [
    { ...saved(source("Film.mkv")), savePath: "/nowhere/torrents/films/" },
    { ...saved(source("Show.mkv")), savePath: "/nowhere/torrents/shows" },
    { ...saved(source("Song.flac")), savePath: join(media, "music") },
    { ...saved(source("Here.mkv")), savePath: media },
  ]);
  const { client } = await app.start();
  const missing = async (replacements: { from: string; to: string }[]) =>
    success(await client.imports.qbittorrent.preview.post({ folder: profile, replacements }))
      .missingFolders;
  const music = { folder: join(media, "music").replaceAll("\\", "/"), torrents: 1 };
  expect(await missing([])).toEqual([{ folder: "/nowhere/torrents", torrents: 2 }, music]);
  expect(await missing([{ from: "/nowhere/torrents", to: media }])).toEqual([
    { folder: "/nowhere/torrents/films", torrents: 1 },
    { folder: "/nowhere/torrents/shows", torrents: 1 },
    music,
  ]);
});

test("a preview reads an open qBittorrent database, hybrids and files that two torrents share", async () => {
  const folder = { "a.bin": 40_000, "b.bin": 70_000, "c.bin": 5 };
  await using hybrid = await versionedPeer("hybrid", folder);
  await using twin = await versionedPeer("v1", folder);
  await using v2 = await versionedPeer("v2", folder);
  await using app = await application();
  const media = join(app.directory, "media");
  await Promise.all(hybrid.files.map(({ bytes, path }) => finished(join(media, path), bytes)));
  const profile = join(app.directory, "profile");
  const record = ({ id, torrentFile }: typeof hybrid, columns = {}) => ({
    columns,
    fields: { file_priority: [1, 0, 1, 0, 1] },
    id,
    pieces: 9,
    savePath: media,
    torrentFile,
  });
  using database = await resumeDatabase(join(profile, "data"), [
    record({ ...hybrid, id: hybrid.idV2.slice(0, 40) }, { category: "sets", stopped: 1 }),
    record(twin),
    record({ ...v2, id: v2.idV2.slice(0, 40) }),
  ]);
  const { client } = await app.start();
  const preview = success(
    await client.imports.qbittorrent.preview.post({ folder: profile, replacements: [] }),
  );
  expect(database.query("SELECT count(*) AS count FROM torrents").get()).toEqual({ count: 3 });
  expect(preview.storage).toBe("database");
  expect(preview.torrents).toMatchObject([
    { category: "sets", id: hybrid.id, length: 110_005, reason: null, verdict: "accepted" },
    { id: twin.id, verdict: "refused" },
    { verdict: "refused" },
  ]);
  expect(preview.torrents[1]?.reason).toStartWith(
    "Its files already belong to another torrent of this import",
  );
  expect(preview.torrents[2]?.reason).toContain("BitTorrent v2");
});

const paddedFolder = {
  file_priority: [1, 0, 1, 0, 1],
  mapped_files: [
    "Shared/a.bin",
    "Shared/.pad/9152",
    "Shared/New name.bin",
    "Shared/.pad/9152",
    "Shared/c.bin",
  ],
};

test.each([
  ["accepts a finished", {}, { paths: [], reason: null, verdict: "accepted" }],
  [
    "refuses an unfinished",
    { pieces: Buffer.from([1, 1, 1, 0, 0, 0, 0]) },
    {
      paths: [],
      reason:
        "Tofu cannot finish a torrent with padding files yet. Finish it in qBittorrent first, then import it.",
      verdict: "refused",
    },
  ],
])("a preview %s v1 torrent whose padding files share a name", async (_, fields, expected) => {
  await using hybrid = await versionedPeer("hybrid", {
    "a.bin": 40_000,
    "b.bin": 40_000,
    "c.bin": 5,
  });
  const padded = paddedV1(hybrid.torrentFile);
  await using app = await application();
  const media = join(app.directory, "media");
  const names = ["a.bin", "New name.bin", "c.bin"];
  await Promise.all(
    hybrid.files.map(({ bytes }, index) =>
      finished(join(media, "Shared", names[index] ?? ""), bytes),
    ),
  );
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [
    { ...padded, fields: { ...paddedFolder, ...fields }, pieces: 7, savePath: media },
  ]);
  const { client } = await app.start();
  const preview = success(
    await client.imports.qbittorrent.preview.post({ folder: profile, replacements: [] }),
  );
  expect(preview.torrents).toMatchObject([{ id: padded.id, length: 80_005, ...expected }]);
});

test("a preview says where an unfinished torrent ends and gives its category the final folder", async () => {
  const names = ["Complete.mkv", "Automatic.mkv", "Second.mkv", "Chosen.mkv", "Lost.mkv"];
  const source = await sources(names);
  await using app = await application();
  const media = join(app.directory, "media");
  const incomplete = join(app.directory, "incomplete");
  await Promise.all(
    names.map((name) =>
      finished(
        join(name === "Complete.mkv" ? media : incomplete, name),
        name === "Complete.mkv" ? source(name).bytes : source(name).bytes.subarray(0, pieceLength),
      ),
    ),
  );
  const unfinished = (name: string, target: string) => ({
    ...saved(source(name), { completed_time: 0, pieces: Buffer.from([1, 0, 0]) }),
    columns: { category: "films", target_save_path: target },
    savePath: incomplete,
  });
  const profile = join(app.directory, "profile");
  using _db = await resumeDatabase(profile, [
    { ...saved(source("Complete.mkv")), columns: { category: "films" }, savePath: media },
    unfinished("Automatic.mkv", ""),
    unfinished("Second.mkv", ""),
    unfinished("Chosen.mkv", media),
    unfinished("Lost.mkv", "/nowhere/films"),
  ]);
  const { client } = await app.start();
  const preview = success(
    await client.imports.qbittorrent.preview.post({ folder: profile, replacements: [] }),
  );
  const final = media.replaceAll("\\", "/");
  const current = incomplete.replaceAll("\\", "/");
  expect(preview.categories).toMatchObject([{ folder: final, name: "films" }]);
  expect(preview.torrents.map(({ finalPath, notes }) => [finalPath, ...notes])).toEqual([
    [final],
    [null, `Stays in ${current} after it finishes.`],
    [null, `Stays in ${current} after it finishes.`],
    [final, `Moves to ${final} after it finishes.`],
    [null, `Stays in ${current} after it finishes: /nowhere/films was not found.`],
  ]);
});

test("a preview reads the piece list of libtorrent 2.1, one bit per piece", async () => {
  const twelve = await sources(["Complete.mkv", "Cut.mkv", "Newer.mkv"], 12);
  const sixteen = await sources(["Full.mkv", "Without first.mkv"], 16);
  const cases = [
    { bytes: [0xff, 0xf0], format: 2, source: twelve("Complete.mkv"), verdict: "accepted" },
    { bytes: [0xff], format: 2, source: twelve("Cut.mkv"), verdict: "checked" },
    { bytes: [0xff, 0xf0], format: 3, source: twelve("Newer.mkv"), verdict: "checked" },
    { bytes: [0xff, 0xff], format: 2, source: sixteen("Full.mkv"), verdict: "accepted" },
    { bytes: [0x7f, 0xff], format: 2, source: sixteen("Without first.mkv"), verdict: "checked" },
  ];
  await using app = await application();
  const media = join(app.directory, "media");
  await Promise.all(cases.map(({ source }) => finished(join(media, source.name), source.bytes)));
  const profile = join(app.directory, "profile");
  await resumeFolder(
    profile,
    cases.map(({ bytes, format, source }) =>
      saved(source, { "file-version": format, pieces: Buffer.from(bytes) }),
    ),
  );
  const { client } = await app.start();
  const preview = success(
    await client.imports.qbittorrent.preview.post({
      folder: profile,
      replacements: [{ from: "/downloads", to: media }],
    }),
  );
  expect(preview.torrents.map(({ name, verdict }) => [name, verdict])).toEqual(
    cases.map(({ source, verdict }) => [source.name, verdict]),
  );
});

test("a preview of a folder without qBittorrent data is refused", async () => {
  await using app = await application();
  const { client } = await app.start();
  const refused = await client.imports.qbittorrent.preview.post({
    folder: app.directory,
    replacements: [],
  });
  expect(refused.status).toBe(404);
});

test("a preview says whether qBittorrent is open", async () => {
  const source = await sources(["Complete.mkv"]);
  await using app = await application();
  const profile = join(app.directory, "profile");
  await resumeFolder(profile, [saved(source("Complete.mkv"))]);
  const { client } = await app.start();
  const running = async () =>
    success(await client.imports.qbittorrent.preview.post({ folder: profile, replacements: [] }))
      .running;
  expect(await running()).toBe(false);
  await using open = await runningProgram(app.directory, "qbittorrent");
  expect(open.exitCode).toBeNull();
  expect(await running()).toBe(true);
});

test("a copy of the qBittorrent database left by a crash is deleted at the next start", async () => {
  const source = await sources(["Complete.mkv"]);
  await using app = await application();
  const profile = join(app.directory, "profile");
  using _database = await resumeDatabase(profile, [saved(source("Complete.mkv"))]);
  const copies = join(app.directory, "state", "qbittorrent-import");
  await mkdir(join(copies, "left"), { recursive: true });
  await Bun.write(join(copies, "left", "torrents.db"), "tracker keys");

  const { client } = await app.start();
  expect(await readdir(join(app.directory, "state"))).not.toContain("qbittorrent-import");
  const preview = success(
    await client.imports.qbittorrent.preview.post({ folder: profile, replacements: [] }),
  );
  expect(preview.torrents).toHaveLength(1);
  expect(await readdir(copies)).toEqual([]);
});
