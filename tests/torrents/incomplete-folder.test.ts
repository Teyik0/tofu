import { expect, test } from "bun:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { link, mkdir, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";

import parseTorrent from "parse-torrent";

import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { interruptedMove, moveServer } from "../helpers/interrupted-move";
import { journalStatuses } from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import {
  hardLinklessVolumeSupported,
  smallVolume,
  smallVolumeSupported,
} from "../helpers/small-volume";
import { webhookReceiver } from "../helpers/webhook-receiver";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

async function moved(client: Client, id: string) {
  await waitFor(
    async () => success(await client.torrents({ id }).host.get()),
    (host) => host.finalPath === null,
  );
  return await waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding",
  );
}

async function postponed(client: Client, id: string, reason: string) {
  return await waitFor(
    async () => success(await client.torrents({ id }).host.get()),
    (host) => host.moveError?.includes(reason) ?? false,
  );
}

function causes(cause: any, label = "body"): void {
  if (cause instanceof SuppressedError) {
    causes((cause as any).error, `${label}.error`);
    causes((cause as any).suppressed, `${label}.suppressed`);
    return;
  }
  console.error(`KILL ${process.env.VARIANT} ${label}: ${String(cause?.name)} ${String(cause?.code)} ${JSON.stringify(String(cause?.message ?? cause)).slice(0, 1500)} ${JSON.stringify(String(cause?.stack)).slice(0, 700)}`);
}

async function diagnosed(run: () => Promise<void>) {
  try {
    await run();
  } catch (cause) {
    causes(cause);
    throw cause;
  }
}

async function readable(client: Client, id: string, bytes: Uint8Array) {
  const content = await waitFor(
    async () => await client.torrents({ id }).files({ index: "0" }).content.get(),
    (result) => result.status !== 409,
  );
  if (content.status !== 200 || content.error) {
    console.error(`KILL ${process.env.VARIANT} content ${content.status} ${JSON.stringify(content.error)}`);
  }
  expectBytes(content, bytes);
}

async function names(folder: string) {
  const found = await readdir(folder);
  return found.filter((name) => !name.endsWith(".parts"));
}

async function bytesOf(path: string) {
  return Array.from(await Bun.file(path).bytes());
}

test("finished downloads leave the incomplete folder and keep seeding, streaming and renaming", async () => {
  await using early = await peer(undefined, "Early.mkv");
  await using source = await peer(512 * 1024, "Movie.mkv");
  await using direct = await peer(undefined, "Direct.mkv");
  await using receiver = webhookReceiver();
  await using app = await application();
  const { client } = await app.start();
  const incomplete = join(app.directory, "incomplete");
  success(await client["completion-webhook"].put({ url: receiver.url }));
  expect(success(await client.settings.get())).toMatchObject({
    incompletePath: null,
    notifyOnCompletion: true,
  });
  success(await client.torrents.post({ paused: false, source: early.magnet }));
  await moved(client, early.id);
  success(await client.settings.patch({ downloadLimit: 128 * 1024, incompletePath: incomplete }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) > 0,
  );
  expect(success(await client.torrents({ id: source.id }).host.get())).toMatchObject({
    finalPath: app.downloadPath,
    moveError: null,
    savePath: join(incomplete, source.id),
  });
  expect(await readdir(app.downloadPath)).not.toContain(source.filename);
  success(await client.settings.patch({ downloadLimit: -1 }));
  await moved(client, source.id);
  expect(await bytesOf(join(app.downloadPath, source.filename))).toEqual(Array.from(source.bytes));
  expect(await readdir(incomplete)).toEqual([]);
  expect((await readdir(app.downloadPath)).filter((name) => name.startsWith(".tofu-move"))).toEqual(
    [],
  );
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count === 2,
  );
  expect(receiver.state.deliveries[1]?.body).toMatchObject({
    torrent: {
      contentPath: join(app.downloadPath, source.filename),
      infoHash: source.id,
      pendingMoveTo: null,
      savePath: app.downloadPath,
    },
  });
  await readable(client, source.id, source.bytes);
  success(
    await client
      .torrents({ id: source.id })
      .rename.post({ name: "Renamed.mkv", path: source.filename }),
  );
  await moved(client, source.id);
  const {
    session: { port },
  } = success(await client.host.get());
  await using leecher = await application();
  const { client: remote } = await leecher.start();
  success(
    await remote.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "movie.torrent"),
      paused: "false",
    }),
  );
  success(await remote.torrents({ id: source.id }).peers.post({ peer: `127.0.0.1:${port}` }));
  await moved(remote, source.id);
  expect(await bytesOf(join(leecher.downloadPath, source.filename))).toEqual(
    Array.from(source.bytes),
  );

  const directPath = join(app.directory, "direct");
  const destination = success(
    await client.destinations.post({
      downloadPath: directPath,
      incompletePath: "",
      name: "Direct",
    }),
  );
  success(
    await client.torrents.post({
      destinationId: destination.id,
      paused: true,
      source: direct.magnet,
    }),
  );
  expect(success(await client.torrents({ id: direct.id }).host.get())).toMatchObject({
    finalPath: null,
    savePath: directPath,
  });
}, 60_000);

test("a partial selection moves with its shared pieces and finishes in the final folder", async () => {
  await using seed = await application();
  const owner = await seed.start();
  const folder = join(seed.downloadPath, "Season");
  const episodes = ["Episode 1.mkv", "Episode 1.nfo", "Episode 2.mkv"].map((name, index) => ({
    bytes: Buffer.alloc(name.endsWith(".nfo") ? 100 : 70_000, index + 1),
    name,
  }));
  await Promise.all(episodes.map(({ bytes, name }) => Bun.write(join(folder, name), bytes)));
  const created = success(
    await owner.client["torrent-creation"].post({
      comment: "",
      path: folder,
      pieceSize: "16384",
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  const { infoHash } = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
  await using receiver = webhookReceiver();
  await using app = await application();
  let server = await app.start();
  success(await server.client["completion-webhook"].put({ url: receiver.url }));
  const incomplete = join(app.directory, "incomplete");
  const library = join(app.directory, "series");
  const destination = success(
    await server.client.destinations.post({
      downloadPath: library,
      incompletePath: incomplete,
      name: "Series",
    }),
  );
  success(
    await server.client.torrents.file.post({
      destinationId: destination.id,
      file: created.torrent,
      paused: "true",
    }),
  );
  success(
    await server.client.torrents({ id: infoHash }).files({ index: "1" }).put({ priority: "skip" }),
  );
  success(
    await server.client.torrents({ id: infoHash }).files({ index: "2" }).put({ priority: "skip" }),
  );
  const partsFile = ".zigtorrent.parts";
  const occupied = join(library, "Season", partsFile);
  await Bun.write(occupied, "Another parts file");
  const { port } = success(await owner.client.host.get()).session;
  success(await server.client.torrents({ id: infoHash }).resume.post());
  success(await server.client.torrents({ id: infoHash }).peers.post({ peer: `127.0.0.1:${port}` }));
  await postponed(server.client, infoHash, "already in the final folder");
  expect(await Bun.file(occupied).text()).toBe("Another parts file");
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count === 1,
  );
  await server.stop();
  await rm(occupied);
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: infoHash }).host.get()),
    (host) => host.finalPath === null,
  );
  expect(await bytesOf(join(library, "Season", "Episode 1.mkv"))).toEqual(
    Array.from(episodes[0]?.bytes ?? []),
  );
  expect(await readdir(incomplete)).toEqual([]);
  expect(await readdir(join(library, "Season"))).toContain(partsFile);
  expect(receiver.state.deliveries[0]?.body).toMatchObject({
    torrent: {
      category: "Series",
      contentPath: join(incomplete, infoHash, "Season"),
      files: 1,
      pendingMoveTo: library,
      size: 70_000,
    },
  });
  success(
    await waitFor(
      async () =>
        await server.client
          .torrents({ id: infoHash })
          .rename.post({ name: "Renamed season", path: "Season" }),
      (renamed) => renamed.status !== 409,
    ),
  );
  expect(await readdir(library)).toEqual(["Renamed season"]);
  const renamedFolder = join(library, "Renamed season");
  const partsFiles = () => readdirSync(renamedFolder).filter((name) => name.endsWith(".parts"));
  expect(partsFiles()).toEqual([`.zigtorrent-${infoHash}.parts`]);
  const written = statSync(join(renamedFolder, "Episode 1.mkv")).mtimeMs;
  await server.stop();
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: infoHash }).get()),
    (torrent) => torrent.error !== null || torrent.status === "seeding",
  );
  expect(partsFiles()).toEqual([`.zigtorrent-${infoHash}.parts`]);
  success(
    await server.client
      .torrents({ id: infoHash })
      .files({ index: "1" })
      .put({ priority: "normal" }),
  );
  success(
    await server.client
      .torrents({ id: infoHash })
      .files({ index: "2" })
      .put({ priority: "normal" }),
  );
  const selected = await waitFor(
    async () => success(await server.client.torrents({ id: infoHash }).get()),
    (torrent) => torrent.error !== null || torrent.files.every((file) => file.progress === 1),
  );
  expect(selected.error).toBeNull();
  expect(statSync(join(renamedFolder, "Episode 1.mkv")).mtimeMs).toBe(written);
  await waitFor(partsFiles, (remaining) => remaining.length === 0);
  expect(await bytesOf(join(library, "Renamed season", "Episode 1.nfo"))).toEqual(
    Array.from(episodes[1]?.bytes ?? []),
  );
  expect(await bytesOf(join(library, "Renamed season", "Episode 2.mkv"))).toEqual(
    Array.from(episodes[2]?.bytes ?? []),
  );
  const foreign = Buffer.concat([Buffer.alloc(4), Buffer.alloc(20, 7), Buffer.alloc(64, 1)]);
  const foreignPath = join(library, `.zigtorrent-${"07".repeat(20)}.parts`);
  await Bun.write(foreignPath, foreign);
  success(
    await waitFor(
      async () =>
        await server.client
          .destinations({ id: destination.id })
          .put({ downloadPath: join(app.directory, "archive"), moveFiles: true, name: "Series" }),
      (saved) => saved.status !== 409,
    ),
  );
  const archived = await names(join(app.directory, "archive", "Renamed season"));
  expect(archived.sort()).toEqual(episodes.map(({ name }) => name));
  const left = await readdir(library, { recursive: true });
  expect(left.filter((name) => name.endsWith(".parts"))).toEqual([basename(foreignPath)]);
  expect(await bytesOf(foreignPath)).toEqual(Array.from(foreign));
  await Bun.sleep(1500);
  expect(receiver.state.deliveries).toHaveLength(1);
}, 60_000);

test("a file that already uses the final name is never overwritten", async () => {
  await using source = await peer();
  await using receiver = webhookReceiver();
  await using app = await application();
  let server = await app.start();
  const incomplete = join(app.directory, "incomplete");
  success(await server.client["completion-webhook"].put({ url: receiver.url }));
  success(await server.client.settings.patch({ incompletePath: incomplete }));
  const existing = join(app.downloadPath, source.filename);
  await mkdir(app.downloadPath, { recursive: true });
  await Bun.write(existing, "Another file of the user");
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  const waiting = await postponed(server.client, source.id, "already in the final folder");
  expect(waiting.savePath).toBe(join(incomplete, source.id));
  expect(await Bun.file(existing).text()).toBe("Another file of the user");
  expect(await bytesOf(join(incomplete, source.id, source.filename))).toEqual(
    Array.from(source.bytes),
  );
  await waitFor(
    () => receiver.state.deliveries.length,
    (count) => count === 1,
  );
  expect(receiver.state.deliveries[0]?.body).toMatchObject({
    torrent: { pendingMoveTo: app.downloadPath, savePath: join(incomplete, source.id) },
  });
  await server.stop();
  await rm(existing);
  server = await app.start();
  await moved(server.client, source.id);
  expect(await bytesOf(existing)).toEqual(Array.from(source.bytes));
  expect(await readdir(incomplete)).toEqual([]);
  await Bun.sleep(1500);
  expect(receiver.state.deliveries).toHaveLength(1);
}, 60_000);

test("a complete download moves beside a parts file it does not need", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.settings.patch({ incompletePath: join(app.directory, "incomplete") }));
  const name = new Bun.CryptoHasher("sha256")
    .update(Buffer.from(source.id, "hex"))
    .update(source.filename)
    .digest("hex");
  const partsFile = join(app.downloadPath, `.zigtorrent-${name}.parts`);
  await Bun.write(partsFile, "Another parts file");
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await moved(client, source.id);
  expect(await bytesOf(join(app.downloadPath, source.filename))).toEqual(Array.from(source.bytes));
  expect(await Bun.file(partsFile).text()).toBe("Another parts file");
}, 60_000);

test.skipIf(!smallVolumeSupported)(
  "a full or disconnected final drive postpones the move and keeps the download",
  () => diagnosed(async () => {
    await using source = await peer(4 * 1024 * 1024, "Movie.mkv");
    await using drive = await smallVolume();
    await using app = await application();
    let server = await app.start();
    const incomplete = join(app.directory, "incomplete");
    const library = join(drive.path, "library");
    const destination = success(
      await server.client.destinations.post({
        downloadPath: library,
        incompletePath: incomplete,
        name: "Drive",
      }),
    );
    const filler = join(drive.path, "filler.bin");
    await Bun.write(filler, new Uint8Array(12 * 1024 * 1024));
    success(
      await server.client.torrents.post({
        destinationId: destination.id,
        paused: false,
        source: source.magnet,
      }),
    );
    await postponed(server.client, source.id, "Not enough space");
    const kept = join(incomplete, source.id, source.filename);
    expect(await Bun.file(kept).bytes()).toEqual(new Uint8Array(source.bytes));
    expect(await names(library)).toEqual([]);
    expect(success(await server.client.torrents({ id: source.id }).get()).status).toBe("seeding");

    await server.stop();
    drive.disconnect();
    server = await app.start();
    await postponed(server.client, source.id, "unavailable");
    expect(await Bun.file(kept).exists()).toBe(true);
    expect(await readdir(drive.path)).toEqual([]);

    await server.stop();
    drive.connect();
    await rm(filler);
    server = await app.start();
    await moved(server.client, source.id);
    expect(await Bun.file(join(library, source.filename)).bytes()).toEqual(
      new Uint8Array(source.bytes),
    );
    expect(existsSync(kept)).toBe(false);
    expect(await names(library)).toEqual([source.filename]);
    await readable(server.client, source.id, source.bytes);
  }),
  90_000,
);

test.skipIf(!(smallVolumeSupported && hardLinklessVolumeSupported)).each([
  { control: "reserved" as const, state: "with a reserved name" },
  { control: "before-commit" as const, state: "before its commit" },
  { control: "after-commit" as const, state: "after its commit" },
  { control: "before-commit" as const, replaced: true, state: "and then replaced" },
])(
  "a drive without hard links receives one verified copy, also interrupted $state",
  async ({ control, replaced }) => {
    await using source = await peer(3 * 1024 * 1024, "Movie.mkv");
    await using drive = await smallVolume({ hardLinks: false });
    await using app = await application({ entry: moveServer });
    const probe = join(drive.path, "probe");
    await Bun.write(probe, "probe");
    await expect(link(probe, `${probe}-link`)).rejects.toThrow();
    const { library, original, target } = await interruptedMove(
      app,
      source,
      [control],
      join(drive.path, "library"),
    );
    expect(journalStatuses(app.directory)).toEqual(["pending"]);
    if (replaced) {
      const other = new Uint8Array(source.bytes.length).fill(9);
      await Bun.write(target, other);
      const { client } = await app.start();
      await postponed(client, source.id, "already in the final folder");
      expect(Buffer.compare(await Bun.file(target).bytes(), other)).toBe(0);
      expect(Buffer.compare(await Bun.file(original).bytes(), source.bytes)).toBe(0);
      expect(journalStatuses(app.directory)).toEqual(["failed"]);
      return;
    }
    const { client } = await app.start();
    await moved(client, source.id);
    expect(Buffer.compare(await Bun.file(target).bytes(), source.bytes)).toBe(0);
    expect(existsSync(original)).toBe(false);
    expect(await names(library)).toEqual([source.filename]);
    expect(journalStatuses(app.directory)).not.toContain("pending");
    success(
      await client
        .torrents({ id: source.id })
        .rename.post({ name: "Renamed.mkv", path: source.filename }),
    );
    expect(await names(library)).toEqual(["Renamed.mkv"]);
    await readable(client, source.id, source.bytes);
  },
  60_000,
);

test.skipIf(process.platform !== "linux" || !hardLinklessVolumeSupported)(
  "a move within a drive without hard links waits for enough space before writing",
  async () => {
    await using source = await peer(4 * 1024 * 1024, "Movie.mkv");
    await using drive = await smallVolume({ hardLinks: false });
    await using app = await application();
    const { client } = await app.start();
    await Bun.write(join(drive.path, "filler.bin"), new Uint8Array(9 * 1024 * 1024));
    const incomplete = join(drive.path, "incomplete");
    const library = join(drive.path, "library");
    const destination = success(
      await client.destinations.post({
        downloadPath: library,
        incompletePath: incomplete,
        name: "Drive",
      }),
    );
    success(
      await client.torrents.post({
        destinationId: destination.id,
        paused: false,
        source: source.magnet,
      }),
    );
    await postponed(client, source.id, "Not enough space");
    expect(await readdir(library)).toEqual([]);
    const original = join(incomplete, source.id, source.filename);
    expect(Buffer.compare(await Bun.file(original).bytes(), source.bytes)).toBe(0);
    expect(journalStatuses(app.directory)).toEqual(["failed"]);
    expect(success(await client.torrents({ id: source.id }).get()).error).toBeNull();
  },
  60_000,
);
