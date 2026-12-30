import { expect, test } from "bun:test";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { flushedLogs } from "../helpers/logs";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

test("four players of one file all get their bytes at the same time", async () => {
  await using source = await peer(4 * 1024 * 1024);
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: 256 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.progress ?? 0) > 0,
  );
  const played = await Promise.all(
    [0, 1, 2, 3].map(async (player) => {
      const start = player * 65_536;
      const response = await fetch(
        `${url}/api/torrents/${source.id}/files/0/stream/${encodeURIComponent(source.filename)}`,
        { headers: { range: `bytes=${start}-${start + 1023}` } },
      );
      return {
        exact: Buffer.from(await response.arrayBuffer()).equals(
          source.bytes.subarray(start, start + 1024),
        ),
        status: response.status,
      };
    }),
  );
  expect(played).toEqual(Array.from({ length: 4 }, () => ({ exact: true, status: 206 })));
}, 60_000);

test("a player gets verified bytes when the engine refuses to reserve them", async () => {
  await using source = await peer(1024 * 1024);
  await using app = await application({
    entry: "tests/helpers/servers/reluctant-engine-server.ts",
  });
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: 64 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const torrent = client.torrents({ id: source.id });
  const { pieceMap } = await waitFor(
    async () => success(await torrent.get()),
    (current) => current.pieceMap.includes(1),
  );
  const start = pieceMap.indexOf(1) * 16_384;
  const response = await fetch(
    `${url}/api/torrents/${source.id}/files/0/stream/${encodeURIComponent(source.filename)}`,
    { headers: { range: `bytes=${start}-${start + 1023}` } },
  );
  expect(response.status).toBe(206);
  expect(Buffer.from(await response.arrayBuffer())).toEqual(
    Buffer.from(source.bytes.subarray(start, start + 1024)),
  );
  expect(await flushedLogs(app.directory, url)).toContain("refused to prioritize playback");
}, 60_000);

test("a player gets its first bytes from a source slower than the server's own limit", async () => {
  await using source = await peer(1024 * 1024);
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.settings.patch({ downloadLimit: 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.progress ?? 0) > 0,
  );
  const link = success(await client["media-links"].post({ fileIndex: 0, torrentId: source.id }));
  const start = 524_288;
  const end = start + 16_384;
  const started = performance.now();
  const players = [
    `${url}/api/torrents/${source.id}/files/0/stream/${encodeURIComponent(source.filename)}`,
    link.url,
  ].map(async (address) => {
    const response = await fetch(address, { headers: { range: `bytes=${start}-${end}` } });
    return { bytes: Buffer.from(await response.arrayBuffer()), status: response.status };
  });
  const value = { bytes: Buffer.from(source.bytes.subarray(start, end + 1)), status: 206 };
  expect(await Promise.allSettled(players)).toEqual([
    { status: "fulfilled", value },
    { status: "fulfilled", value },
  ]);
  expect(performance.now() - started).toBeGreaterThan(16_000);
}, 90_000);

test("a player waits only for the bytes it asks for", async () => {
  const size = 6 * 1024 * 1024;
  await using seed = await application();
  const season = await seededSeason(seed, {
    "Episode 1.mkv": Buffer.alloc(5000, 117),
    "Episode 2.mkv": Buffer.alloc(size, 118),
    "Episode 3.mkv": Buffer.alloc(size, 119),
  });
  await using app = await application();
  const { client } = await app.start();
  const torrent = client.torrents({ id: season.id });
  success(await client.settings.patch({ downloadLimit: 256 * 1024 }));
  success(await client.torrents.file.post({ file: season.file, paused: "false" }));
  await season.connect(client);
  await waitFor(
    async () => success(await torrent.get()),
    ({ progress }) => (progress ?? 0) > 0,
  );
  const play = async (index: string, range: string) =>
    await torrent
      .files({ index })
      .stream({ name: `Episode ${Number(index) + 1}.mkv` })
      .get({ headers: { range } });

  const start = await play("2", "bytes=0-131071");
  expect(start.status).toBe(206);
  expect(success(await torrent.get()).progress).toBeLessThan(0.4);
  const seek = await play("2", "bytes=262144-263167");
  expect(seek.status).toBe(206);
  expect(success(await torrent.get()).progress).toBeLessThan(0.4);

  expect((await play("0", "bytes=0-1023")).status).toBe(206);
  await waitFor(
    async () => success(await torrent.get()),
    ({ files }) => files[0]?.progress === 1,
  );
  success(await client.settings.patch({ downloadLimit: 1024 }));
  let waiting = true;
  const slow = (async () => {
    await play("2", "bytes=5242880-5308415");
    waiting = false;
  })();
  await Bun.sleep(500);
  expect((await play("0", "bytes=0-1023")).status).toBe(206);
  expect(waiting).toBe(true);
  success(await client.settings.patch({ downloadLimit: 0 }));
  await slow;
}, 90_000);

test("a skipped file is refused with its reason, and plays once it is selected", async () => {
  const size = 1024 * 1024;
  await using seed = await application();
  const season = await seededSeason(seed, {
    "Episode 1.mkv": Buffer.alloc(size, 117),
    "Episode 2.mkv": Buffer.alloc(size, 118),
  });
  await using app = await application();
  const { client } = await app.start();
  const torrent = client.torrents({ id: season.id });
  success(await client.torrents.file.post({ file: season.file, paused: "true" }));
  success(await torrent.files({ index: "1" }).put({ priority: "skip" }));
  success(await torrent.resume.post());
  await season.connect(client);
  await waitFor(
    async () => success(await torrent.get()),
    ({ status }) => status === "seeding",
  );
  const play = async () =>
    await torrent
      .files({ index: "1" })
      .stream({ name: "Episode 2.mkv" })
      .get({ headers: { range: "bytes=524288-525311" } });
  const refused = await play();
  expect(refused.status).toBe(409);
  expect(refused.error?.value).toMatchObject({
    detail: "This file is skipped. Set its priority to Normal to play it.",
  });
  expect(success(await torrent.get()).files[1]?.downloaded).toBe(0);

  success(await torrent.files({ index: "1" }).put({ priority: "normal" }));
  const played = await waitFor(play, ({ status }) => status === 206);
  expect(played.error).toBeNull();
}, 60_000);

test("a file played right after it is ticked never sends bytes it does not hold yet", async () => {
  const episodes = Object.fromEntries(
    [24, 24, 24, 2, 24, 24].map((size, index) => [
      `Episode ${index + 1}.mkv`,
      Buffer.alloc(size * 1024, 65 + index),
    ]),
  );
  await using seed = await application();
  const season = await seededSeason(seed, episodes);
  await using app = await application({
    entry: "tests/helpers/servers/reluctant-engine-server.ts",
  });
  const { client, url } = await app.start();
  const torrent = client.torrents({ id: season.id });
  success(await client.torrents.file.post({ file: season.file, paused: "true" }));
  const { files } = success(await torrent.get());
  const ticked = files.filter((_, index) => index % 2 === 1);
  for (const { index } of ticked) {
    // biome-ignore lint/performance/noAwaitInLoops: One priority at a time, as a person ticks files.
    success(await torrent.files({ index: String(index) }).put({ priority: "skip" }));
  }
  success(await torrent.resume.post());
  await season.connect(client);
  await waitFor(
    async () => success(await torrent.get()),
    ({ status }) => status === "seeding",
  );
  const play = async ({ index, name }: (typeof files)[number]) => {
    const response = await fetch(
      `${url}/api/torrents/${season.id}/files/${index}/stream/${encodeURIComponent(name)}`,
      { headers: { range: "bytes=0-1023" } },
    );
    const bytes = Buffer.from(await response.arrayBuffer());
    if (response.status !== 206) {
      return `${response.status} ${bytes.toString()}`;
    }
    return bytes.equals(Buffer.alloc(1024, episodes[name])) ? "exact" : "wrong bytes";
  };
  const first: string[] = [];
  for (const file of ticked) {
    // biome-ignore lint/performance/noAwaitInLoops: Each file is played as soon as it is ticked.
    success(await torrent.files({ index: String(file.index) }).put({ priority: "normal" }));
    first.push(await play(file));
  }
  expect(first).toEqual(["exact", expect.stringContaining("still being prepared"), "exact"]);
  const later = await Promise.all(
    ticked.map((file) =>
      waitFor(
        () => play(file),
        (answer) => answer === "exact",
      ),
    ),
  );
  expect(later).toEqual(["exact", "exact", "exact"]);
}, 90_000);

test("a paused torrent plays its finished files and names the ones it has not written", async () => {
  const sizes = [24 * 1024, 2 * 1024, 512 * 1024, 24 * 1024];
  await using seed = await application();
  const season = await seededSeason(
    seed,
    Object.fromEntries(
      sizes.map((size, index) => [`Episode ${index + 1}.mkv`, Buffer.alloc(size, 65 + index)]),
    ),
  );
  await using app = await application({
    entry: "tests/helpers/servers/reluctant-engine-server.ts",
  });
  let server = await app.start();
  const torrent = () => server.client.torrents({ id: season.id });
  const tick = async (index: number, priority: "normal" | "skip") =>
    success(
      await torrent()
        .files({ index: String(index) })
        .put({ priority }),
    );
  const reach = async (wanted: string) =>
    await waitFor(
      async () => success(await torrent().get()),
      ({ status }) => status === wanted,
    );
  const play = async (index: number) => {
    const response = await fetch(
      `${server.url}/api/torrents/${season.id}/files/${index}/stream/Episode%20${index + 1}.mkv`,
      { headers: { range: "bytes=0-1023" }, signal: AbortSignal.timeout(20_000) },
    );
    const bytes = Buffer.from(await response.arrayBuffer());
    return response.status === 206
      ? bytes.equals(Buffer.alloc(1024, 65 + index))
      : `${response.status} ${bytes.toString()}`;
  };
  success(await server.client.torrents.file.post({ file: season.file, paused: "true" }));
  await tick(1, "skip");
  await tick(2, "skip");
  success(await torrent().resume.post());
  await season.connect(server.client);
  await reach("seeding");
  success(await server.client.settings.patch({ downloadLimit: 1024 }));
  await tick(0, "skip");
  await Bun.sleep(1500);
  await tick(2, "normal");
  const waiting = play(2);
  await Bun.sleep(200);
  success(await torrent().pause.post());
  expect(await waiting).toStartWith("499 ");
  await reach("paused");

  await tick(0, "normal");
  expect(await play(0)).toBe(true);
  await tick(1, "normal");
  expect(await play(1)).toContain("Resume this torrent to play it");
  await server.stop();
  server = await app.start();
  expect(await play(0)).toBe(true);
  expect(await play(1)).toContain("Resume this torrent to play it");
}, 90_000);
