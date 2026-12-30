import { expect, test } from "bun:test";
import { mkdir, rename, rm, symlink, watch } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { torrentFile, torrentFiles } from "../helpers/torrent-files";

const claimedByAnotherTorrent = {
  status: 409,
  value: { detail: expect.stringContaining("already used by another torrent") },
};

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

async function addPaused(client: Client, torrent: { file: File; id: string }) {
  success(await client.torrents.file.post({ file: torrent.file, paused: "true" }));
}

test("sixty torrents added while others leave the same folder all succeed at the first attempt", async () => {
  const torrents = await torrentFiles(
    Array.from({ length: 60 }, (_, index) => `Episode ${index}.mkv`),
  );
  await using app = await application();
  const { client } = await app.start();
  const library = join(app.directory, "library");
  await Promise.all(torrents.map(({ bytes, name }) => Bun.write(join(library, name), bytes)));
  const refused: unknown[] = [];
  const waiting = [...torrents];
  for (let first = waiting.shift(); first; first = waiting.shift()) {
    const downloadPath = join(app.directory, `staging ${waiting.length}`);
    const add = ({ file }: { file: File }) =>
      client.torrents.file.post({ downloadPath, file, paused: "true" });
    // biome-ignore lint/performance/noAwaitInLoops: Each round starts with one torrent in its own folder.
    success(await add(first));
    const results = await Promise.all([
      client.torrents({ id: first.id }).locate.post({ downloadPath: library }),
      ...waiting.splice(0, 5).map(add),
    ]);
    refused.push(...results.map(({ error }) => error).filter((error) => error !== null));
  }
  expect(refused).toEqual([]);
  expect(success(await client.state.get({ query: { detail: "false" } })).torrents).toHaveLength(60);
}, 90_000);

test("only one of several torrents located in the same folder at once owns their common file", async () => {
  const torrents = await torrentFiles(Array.from({ length: 8 }, () => "Shared.mkv"));
  await using app = await application();
  const { client } = await app.start();
  const library = join(app.directory, "library");
  await Bun.write(join(library, "Shared.mkv"), torrents[0]?.bytes ?? "");
  for (const [index, torrent] of torrents.entries()) {
    const downloadPath = join(app.directory, `staging ${index}`);
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent waits in its own folder.
    success(await client.torrents.file.post({ downloadPath, file: torrent.file, paused: "true" }));
  }
  const located = await Promise.all(
    torrents.map(({ id }) => client.torrents({ id }).locate.post({ downloadPath: library })),
  );
  const refused = located.filter(({ status }) => status !== 200);
  expect(refused).toHaveLength(torrents.length - 1);
  for (const { error } of refused) {
    expect(error).toMatchObject(claimedByAnotherTorrent);
  }
});

async function locateDuringMove(client: Client, id: string, library: string) {
  for await (const { filename } of watch(library)) {
    if (filename?.startsWith(".tofu-move-")) {
      return await client.torrents({ id }).locate.post({ downloadPath: library });
    }
  }
  throw new Error("The move must create its staging folder");
}

const sharedNames = [
  ["Shared.mkv", "Shared.mkv"],
  ...(process.platform === "linux" ? [] : [["Film.mkv", "film.mkv"]]),
];

test.each(sharedNames)(
  "a torrent cannot be located on the file that another one is being moved to (%s, %s)",
  async (...names) => {
    const [moving, locating] = await torrentFiles(names, 96 * 1024 * 1024);
    if (!(moving && locating)) {
      throw new Error("The fixture engine created no torrent");
    }
    await using app = await application();
    const { client } = await app.start();
    const library = join(app.directory, "library");
    await addPaused(client, moving);
    await Bun.write(join(app.downloadPath, moving.name), moving.bytes);
    success(
      await client.torrents({ id: moving.id }).locate.post({ downloadPath: app.downloadPath }),
    );
    success(
      await client.torrents.file.post({
        downloadPath: join(app.directory, "staging"),
        file: locating.file,
        paused: "true",
      }),
    );
    const category = success(
      await client.destinations.post({ downloadPath: library, name: "Library" }),
    );
    const results = await Promise.all([
      locateDuringMove(client, locating.id, library),
      client
        .torrents({ id: moving.id })
        .organization.put({ autoManaged: true, categoryId: category.id, tags: [] }),
    ]);
    const hosts = await Promise.all(
      [moving, locating].map(({ id }) => client.torrents({ id }).host.get()),
    );
    expect(hosts.filter((host) => success(host).savePath === library)).toHaveLength(1);
    const refused = results.filter(({ status }) => status !== 200);
    expect(refused).toHaveLength(1);
    expect(refused[0]?.error).toMatchObject(claimedByAnotherTorrent);
  },
  60_000,
);

test("a claimed file stays refused to other torrents by add, locate, move and rename, before and after a restart", async () => {
  const owner = await torrentFile("Claimed.mkv");
  const locating = await torrentFile("Claimed.mkv");
  const moving = await torrentFile("Claimed.mkv");
  const renaming = await torrentFile("Other.mkv");
  const adding = await torrentFile("Claimed.mkv");
  await using app = await application();
  let server = await app.start();
  const library = join(app.directory, "library");
  const elsewhere = join(app.directory, "elsewhere");
  await Bun.write(join(library, owner.name), owner.bytes);
  await Bun.write(join(library, renaming.name), renaming.bytes);
  await Bun.write(join(elsewhere, moving.name), moving.bytes);
  for (const torrent of [owner, locating, moving, renaming]) {
    // biome-ignore lint/performance/noAwaitInLoops: The torrents enter the library in a fixed order.
    await addPaused(server.client, torrent);
  }
  success(await server.client.torrents({ id: owner.id }).locate.post({ downloadPath: library }));
  success(await server.client.torrents({ id: renaming.id }).locate.post({ downloadPath: library }));
  success(await server.client.torrents({ id: moving.id }).locate.post({ downloadPath: elsewhere }));
  const category = success(
    await server.client.destinations.post({ downloadPath: library, name: "Library" }),
  );
  await rm(join(library, owner.name));

  async function expectRefusals() {
    const { client } = server;
    expect(
      (await client.torrents({ id: locating.id }).locate.post({ downloadPath: library })).error,
    ).toMatchObject(claimedByAnotherTorrent);
    expect(
      (
        await client
          .torrents({ id: moving.id })
          .organization.put({ autoManaged: true, categoryId: category.id, tags: [] })
      ).error,
    ).toMatchObject(claimedByAnotherTorrent);
    expect(
      (
        await client
          .torrents({ id: renaming.id })
          .rename.post({ name: owner.name, path: renaming.name })
      ).error,
    ).toMatchObject(claimedByAnotherTorrent);
    expect(success(await client.torrents({ id: moving.id }).host.get()).savePath).toBe(elsewhere);
    expect(await Bun.file(join(library, owner.name)).exists()).toBe(false);
  }

  await expectRefusals();
  await server.stop();
  server = await app.start();
  await expectRefusals();
  success(
    await server.client.torrents.file.post({
      destinationId: category.id,
      file: adding.file,
      paused: "false",
    }),
  );
  const refused = await waitFor(
    async () => success(await server.client.torrents({ id: adding.id }).get()),
    (torrent) => torrent.error !== null,
  );
  expect(refused.error).toContain("already used by another torrent");
  expect(await Bun.file(join(library, owner.name)).exists()).toBe(false);
}, 60_000);

test("a refused add creates no destination, and one folder is one destination", async () => {
  const [first, second] = await torrentFiles(["Movie.mkv", "Other.mkv"]);
  if (!(first && second)) {
    throw new Error("The fixture engine created no torrent");
  }
  await using app = await application();
  const { client } = await app.start();
  const add = ({ file }: typeof first, folder: string) =>
    client.torrents.file.post({ downloadPath: join(app.directory, folder), file, paused: "true" });
  const names = async () =>
    success(await client.state.get()).destinations.map((destination) => destination.name);
  const initial = await names();
  success(await add(first, "tv-sonarr"));
  expect((await add(first, "refused")).status).toBe(409);
  expect(await names()).toEqual([...initial, "tv-sonarr"]);
  success(await add(second, "TV-Sonarr"));
  expect(await names()).toEqual(
    process.platform === "linux"
      ? [...initial, "tv-sonarr", "TV-Sonarr"]
      : [...initial, "tv-sonarr"],
  );
});

test("a file is free as soon as its torrent moves, takes another name or leaves, and never before", async () => {
  const first = await torrentFile("Film.mkv");
  const second = await torrentFile("Film.mkv");
  await using app = await application();
  let server = await app.start();
  const library = join(app.directory, "library");
  const elsewhere = join(app.directory, "elsewhere");
  await Bun.write(join(library, first.name), first.bytes);
  await addPaused(server.client, first);
  await addPaused(server.client, second);

  const torrentOf = ({ id }: { id: string }) => server.client.torrents({ id });
  async function locate(torrent: typeof first, folder: string) {
    await Bun.write(join(folder, torrent.name), torrent.bytes);
    success(await torrentOf(torrent).locate.post({ downloadPath: folder }));
  }
  async function expectRefused(torrent: typeof first, folder: string) {
    expect((await torrentOf(torrent).locate.post({ downloadPath: folder })).error).toMatchObject(
      claimedByAnotherTorrent,
    );
  }

  await locate(first, library);
  await expectRefused(second, library);
  await locate(first, elsewhere);
  await expectRefused(second, elsewhere);
  await locate(second, library);
  await expectRefused(first, library);

  success(await torrentOf(second).rename.post({ name: "Renamed.mkv", path: second.name }));
  await locate(first, library);
  await rm(join(library, first.name));
  expect(
    (await torrentOf(second).rename.post({ name: first.name, path: "Renamed.mkv" })).error,
  ).toMatchObject(claimedByAnotherTorrent);
  await locate(first, library);

  success(await torrentOf(first).delete({ deleteFiles: true }));
  expect(await Bun.file(join(library, first.name)).exists()).toBe(false);
  expect(await Bun.file(join(library, "Renamed.mkv")).bytes()).toEqual(
    new Uint8Array(second.bytes),
  );
  success(await torrentOf(second).rename.post({ name: second.name, path: "Renamed.mkv" }));
  await server.stop();
  server = await app.start();
  await addPaused(server.client, first);
  await expectRefused(first, library);
  success(await torrentOf(second).delete({ deleteFiles: true }));
  expect(await Bun.file(join(library, second.name)).exists()).toBe(false);
  await locate(first, library);
}, 60_000);

test("a torrent added again cannot take back a file that another torrent has claimed since", async () => {
  const first = await torrentFile("Kept.mkv");
  const second = await torrentFile("Kept.mkv");
  await using app = await application();
  const { client } = await app.start();
  await addPaused(client, first);
  await addPaused(client, second);
  await Bun.write(join(app.downloadPath, first.name), first.bytes);
  success(await client.torrents({ id: first.id }).locate.post({ downloadPath: app.downloadPath }));
  success(await client.torrents({ id: first.id }).delete({ deleteFiles: false }));
  success(await client.torrents({ id: second.id }).locate.post({ downloadPath: app.downloadPath }));
  expect(
    (await client.torrents.file.post({ file: first.file, paused: "true" })).error,
  ).toMatchObject(claimedByAnotherTorrent);
  success(await client.torrents({ id: second.id }).delete({ deleteFiles: false }));
  success(await client.torrents.file.post({ file: first.file, paused: "true" }));
});

test("a claimed file stays claimed while its folder is away, replaced or mounted at another path", async () => {
  const owner = await torrentFile("Claimed.mkv");
  const other = await torrentFile("Claimed.mkv");
  await using app = await application();
  const { client } = await app.start();
  const drive = join(app.directory, "drive");
  const mount = join(app.directory, "mount");
  const remounted = join(app.directory, "remounted");
  await Bun.write(join(drive, "library", owner.name), owner.bytes);
  await symlink(drive, mount, "junction");
  await addPaused(client, owner);
  await addPaused(client, other);
  success(
    await client.torrents({ id: owner.id }).locate.post({ downloadPath: join(mount, "library") }),
  );

  async function expectRefused(root: string) {
    const downloadPath = join(root, "library");
    expect(
      (await client.torrents({ id: other.id }).locate.post({ downloadPath })).error,
    ).toMatchObject(claimedByAnotherTorrent);
  }

  await expectRefused(drive);
  await rename(drive, remounted);
  await expectRefused(remounted);
  await mkdir(join(drive, "library"), { recursive: true });
  await expectRefused(mount);
  await expectRefused(drive);
  await rm(drive, { recursive: true });
  await rename(remounted, drive);
  await expectRefused(mount);
  await expectRefused(drive);
}, 30_000);

test("a crash just after a torrent is located keeps its new folder and its claim", async () => {
  const torrent = await torrentFile("Located.mkv");
  await using app = await application();
  const server = await app.start();
  const library = join(app.directory, "library");
  const path = join(library, torrent.name);
  await Bun.write(path, torrent.bytes);
  await addPaused(server.client, torrent);
  success(await server.client.torrents({ id: torrent.id }).locate.post({ downloadPath: library }));
  await server.kill();
  const { client } = await app.start();
  const located = client.torrents({ id: torrent.id });
  expect(success(await located.host.get()).savePath).toBe(library);
  expect(success(await located.get())).toMatchObject({ progress: 1, status: "paused" });
  success(await located.delete({ deleteFiles: true }));
  expect(await Bun.file(path).exists()).toBe(false);
});
