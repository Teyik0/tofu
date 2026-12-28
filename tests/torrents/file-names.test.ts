import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored } from "../helpers/double-claim";
import { interruptedMove } from "../helpers/journal-recovery";
import { torrentFile, torrentFiles } from "../helpers/torrent-files";

test.skipIf(process.platform === "linux").each([
  { claimed: "Movie.mkv", form: "case", other: "movie.mkv" },
  {
    claimed: "Caf\u00E9.mkv",
    form: "Unicode form",
    other: "Cafe\u0301.mkv",
  },
  {
    claimed: "\u0390.mkv",
    form: "case with several accents",
    other: "\u03AA\u0301.mkv",
  },
])("a claimed file stays refused under a name of another $form", async ({ claimed, other }) => {
  const owner = await torrentFile(claimed);
  const locating = await torrentFile(other);
  await using app = await application();
  const { client } = await app.start();
  const library = join(app.directory, "library");
  await Bun.write(join(library, owner.name), owner.bytes);
  success(await client.torrents.file.post({ file: owner.file, paused: "true" }));
  success(await client.torrents.file.post({ file: locating.file, paused: "true" }));
  success(await client.torrents({ id: owner.id }).locate.post({ downloadPath: library }));
  const located = await client.torrents({ id: locating.id }).locate.post({ downloadPath: library });
  expect(located.error).toMatchObject({
    status: 409,
    value: { detail: expect.stringContaining(owner.id.slice(0, 8)) },
  });
  expect(await Bun.file(join(library, owner.name)).bytes()).toEqual(new Uint8Array(owner.bytes));
});

const foldsCase = process.platform !== "linux";

test.each([
  { folder: "link/library", form: "through another link", other: "Movie.mkv" },
  ...(foldsCase
    ? [{ folder: "library", form: "under a name of another case", other: "movie.mkv" }]
    : []),
])(
  "finishing a move keeps the old file that another torrent uses $form",
  async ({ folder, other }) => {
    const moving = await torrentFile("Movie.mkv");
    const owner = await torrentFile(other);
    await using app = await application();
    const library = join(app.directory, "library");
    const path = join(library, moving.name);
    const bytes = new Uint8Array(moving.bytes);
    await Bun.write(path, moving.bytes);
    await symlink(app.directory, join(app.directory, "link"), "junction");
    let server = await app.start();
    success(await server.client.torrents.file.post({ file: moving.file, paused: "true" }));
    success(await server.client.torrents.file.post({ file: owner.file, paused: "true" }));
    success(
      await server.client
        .torrents({ id: moving.id })
        .locate.post({ downloadPath: join(app.directory, folder) }),
    );
    await server.stop();
    await interruptedMove(app.directory, [moving.id]);
    changeStored(app.directory, owner.id, (entry) => {
      entry.detail.savePath = library;
      entry.storageClaimed = true;
      entry.storageRoot = null;
    });
    server = await app.start();
    expect(await Bun.file(join(app.directory, "moved", moving.name)).bytes()).toEqual(bytes);
    expect(await Bun.file(path).bytes()).toEqual(bytes);
  },
  60_000,
);

test.skipIf(realpathSync.native(tmpdir()) === tmpdir()).each([
  { claimed: "its real path", typed: (real: string, short: string) => [real, short] },
  { claimed: "the path the system gives", typed: (real: string, short: string) => [short, real] },
])(
  "a file claimed through $claimed stays refused when its folder is typed another way",
  async ({ typed }) => {
    const [owner, locating] = await torrentFiles(["Movie.mkv", "Movie.mkv"]);
    if (!(owner && locating)) {
      throw new Error("The fixture engine created no torrent");
    }
    await using app = await application();
    const { client } = await app.start();
    const [first, second] = typed(realpathSync.native(app.directory), app.directory);
    const library = join(first ?? "", "library");
    const typedAgain = join(second ?? "", "library");
    await Bun.write(join(library, owner.name), owner.bytes);
    success(await client.torrents.file.post({ file: owner.file, paused: "true" }));
    success(await client.torrents.file.post({ file: locating.file, paused: "true" }));
    success(await client.torrents({ id: owner.id }).locate.post({ downloadPath: library }));
    const located = await client
      .torrents({ id: locating.id })
      .locate.post({ downloadPath: typedAgain });
    expect(located.error).toMatchObject({
      status: 409,
      value: { detail: expect.stringContaining(owner.id.slice(0, 8)) },
    });
  },
  60_000,
);
