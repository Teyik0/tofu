import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { versionedPeer } from "../helpers/hybrid-peer";
import { waitFor } from "../helpers/poll";
import { torrentFile } from "../helpers/torrent-files";

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];

async function seeding(client: Client, id: string) {
  await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ status }) => status === "seeding",
  );
}

async function checkedAgain({ directory }: Application) {
  const path = join(directory, "state", "ownership-checks");
  const count = async () => (existsSync(path) ? Number(await readFile(path, "utf8")) : 0);
  const before = await count();
  await waitFor(count, (checks) => checks >= before + 3);
  const differences = join(directory, "state", "ownership-differences");
  expect(existsSync(differences) ? await readFile(differences, "utf8") : "").toBe("");
}

test("the known owner of every file stays right while torrents are added, renamed, moved, located, removed and added again", async () => {
  await using season = await versionedPeer("v1", {
    "Episode 1.mkv": 40_000,
    "Episode 2.mkv": 40_000,
  });
  const film = await torrentFile("Film.mkv");
  await using app = await application({
    entry: "tests/helpers/servers/checked-ownership-server.ts",
  });
  let { client, stop } = await app.start();
  const incompletePath = join(app.directory, "incomplete");
  success(await client.settings.patch({ incompletePath }));

  const source = `magnet:?xt=urn:btih:${season.id}&x.pe=${season.address}`;
  success(await client.torrents.post({ paused: false, source }));
  await waitFor(
    async () => success(await client.torrents({ id: season.id }).host.get()),
    ({ finalPath, savePath }) => finalPath === null && savePath === app.downloadPath,
  );
  await seeding(client, season.id);
  await checkedAgain(app);

  const { files } = success(await client.torrents({ id: season.id }).host.get());
  success(
    await client
      .torrents({ id: season.id })
      .rename.post({ name: "Pilot.mkv", path: files[0]?.path ?? "" }),
  );
  await seeding(client, season.id);
  await checkedAgain(app);

  const archive = join(app.directory, "archive");
  const category = success(
    await client.destinations.post({ downloadPath: archive, name: "Archive" }),
  );
  const organized = { autoManaged: true, categoryId: category.id, tags: [] };
  success(await client.torrents({ id: season.id }).organization.put(organized));
  await waitFor(
    async () => success(await client.torrents({ id: season.id }).host.get()),
    ({ savePath }) => savePath === archive,
  );
  await seeding(client, season.id);
  await checkedAgain(app);

  const library = join(app.directory, "library");
  await Bun.write(join(library, film.name), film.bytes);
  const add = async (downloadPath: string) =>
    success(await client.torrents.file.post({ downloadPath, file: film.file, paused: "true" }));
  await add(join(app.directory, "staging"));
  await checkedAgain(app);
  success(await client.torrents({ id: film.id }).locate.post({ downloadPath: library }));
  await checkedAgain(app);
  success(await client.torrents({ id: film.id }).delete({ deleteFiles: false }));
  await add(library);
  await checkedAgain(app);
  success(await client.torrents({ id: film.id }).resume.post({}));
  await checkedAgain(app);

  await stop();
  ({ client, stop } = await app.start());
  await seeding(client, season.id);
  await checkedAgain(app);
  success(await client.torrents({ id: season.id }).delete({ deleteFiles: true }));
  success(await client.torrents({ id: film.id }).delete({ deleteFiles: false }));
  await add(join(app.directory, "other"));
  await checkedAgain(app);
}, 90_000);
