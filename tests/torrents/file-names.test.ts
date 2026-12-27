import { expect, test } from "bun:test";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { torrentFile } from "../helpers/torrent-files";

test.skipIf(process.platform === "linux").each([
  { claimed: "Movie.mkv", form: "case", other: "movie.mkv" },
  {
    claimed: "Caf\u00E9.mkv",
    form: "Unicode form",
    other: "Cafe\u0301.mkv",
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
