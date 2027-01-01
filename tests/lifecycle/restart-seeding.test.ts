import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmod, link, utimes } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { requestPiece } from "../helpers/piece-request";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import {
  damageFile,
  damageSilently,
  forgetVerification,
  ownedFiles,
  settledRecords,
  verifiedRecords,
} from "../helpers/storage";

const pieceLength = 16_384;

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Source = Awaited<ReturnType<typeof peer>>;

async function reaches(server: Server, id: string, status: string) {
  return await waitFor(
    async () => success(await server.client.torrents({ id }).get()),
    (torrent) => torrent.status === status,
  );
}

async function recorded(directory: string, id: string) {
  await waitFor(
    () => Promise.resolve(verifiedRecords(directory, id)),
    (files) => files.length > 0 && files.every(Boolean),
  );
}

async function downloaded(app: Application, source: Source) {
  const server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await reaches(server, source.id, "seeding");
  await recorded(app.directory, source.id);
  await server.stop();
  return join(app.downloadPath, source.filename);
}

test("a restart seeds verified data at once, never uploads a piece damaged since, and Verify finds it", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application();
  const path = await downloaded(app, source);
  await damageSilently(app.directory, source.id, { path, position: 3 * pieceLength + 1 });
  const seed = await app.start();
  expect((await reaches(seed, source.id, "seeding")).error).toBeNull();
  const { port } = success(await seed.client.host.get()).session;
  expect(await requestPiece(port, source.id, { index: 0, length: pieceLength })).toEqual(
    new Uint8Array(source.bytes.subarray(0, pieceLength)),
  );
  expect(await requestPiece(port, source.id, { index: 3, length: pieceLength })).toBeNull();

  await using other = await application();
  const { client } = await other.start();
  const file = new File([new Uint8Array(source.torrentFile)], "source.torrent");
  success(await client.torrents.file.post({ file, paused: "false" }));
  success(await client.torrents({ id: source.id }).peers.post({ peer: `127.0.0.1:${port}` }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.downloaded === 3 * pieceLength,
  );
  await Bun.sleep(3000);
  expect(success(await client.torrents({ id: source.id }).get())).toMatchObject({
    downloaded: 3 * pieceLength,
  });

  await seed.client.torrents({ id: source.id }).verify.post();
  expect(success(await seed.client.torrents({ id: source.id }).host.get())).toMatchObject({
    storageIssue: { paths: [source.filename] },
  });
}, 60_000);

test("a download moved to its final folder is recorded there and not read again at the next start", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application();
  let server = await app.start();
  const incompletePath = join(app.directory, "incomplete");
  success(await server.client.settings.patch({ incompletePath }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).host.get()),
    ({ finalPath, savePath }) => finalPath === null && savePath === app.downloadPath,
  );
  await reaches(server, source.id, "seeding");
  await recorded(app.directory, source.id);
  await server.stop();

  const path = join(app.downloadPath, source.filename);
  await damageSilently(app.directory, source.id, { path, position: 1 });
  server = await app.start();
  expect((await reaches(server, source.id, "seeding")).error).toBeNull();
  expect(verifiedRecords(app.directory, source.id)).toEqual([true]);
});

test.each([
  { edited: false, start: "seeds at once" },
  { edited: true, start: "is read again when that file was edited" },
])(
  "a finished pack with a file unticked since $start after a restart",
  async ({ edited }) => {
    await using source = await peer(undefined, "Season", {
      files: {
        "Episode 1.mkv": randomBytes(4 * pieceLength),
        "Episode 2.mkv": randomBytes(4 * pieceLength),
      },
    });
    await using app = await application();
    const folder = await downloaded(app, source);
    const server = await app.start();
    await reaches(server, source.id, "seeding");
    success(
      await server.client
        .torrents({ id: source.id })
        .files({ index: "1" })
        .put({ priority: "skip" }),
    );
    await Bun.sleep(22_000);
    await server.stop();
    await damageSilently(app.directory, source.id, {
      path: join(folder, "Episode 1.mkv"),
      position: 1,
    });
    if (edited) {
      await damageFile(join(folder, "Episode 2.mkv"), 1);
    }

    const { client } = await app.start();
    const started = await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      ({ error, status }) => error !== null || ["downloading", "idle", "seeding"].includes(status),
    );
    expect(started.status === "seeding").toBe(!edited);
  },
  60_000,
);

test("data that was never recorded as verified is read again before it is seeded", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application();
  const path = await downloaded(app, source);
  forgetVerification(app.directory, source.id);
  let server = await app.start();
  await reaches(server, source.id, "seeding");
  await recorded(app.directory, source.id);
  await server.stop();

  forgetVerification(app.directory, source.id);
  await damageSilently(app.directory, source.id, { path, position: 1 });
  server = await app.start();
  const failed = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.error !== null,
  );
  expect(failed.status).not.toBe("seeding");
  expect(verifiedRecords(app.directory, source.id)).toEqual([false]);
});

test("a file keeps its verified mark when Verify also reads many unselected files", async () => {
  const names = Array.from({ length: 41 }, (_, index) => `Episode ${100 + index}.mkv`);
  await using seed = await application();
  const source = await seededSeason(
    seed,
    Object.fromEntries(names.map((name) => [name, randomBytes(4 * pieceLength)])),
  );
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.file.post({ file: source.file, paused: "true" }));
  const torrent = client.torrents({ id: source.id });
  const others = names.slice(1);
  for (const index of others.keys()) {
    // biome-ignore lint/performance/noAwaitInLoops: Each selection follows the one before.
    success(await torrent.files({ index: `${index + 1}` }).put({ priority: "skip" }));
  }
  const folder = join(app.downloadPath, "Season");
  success(await torrent.resume.post());
  await source.connect(client);
  await waitFor(
    async () => success(await torrent.get()),
    ({ status }) => status === "seeding",
  );
  await recorded(app.directory, source.id);
  await Promise.all(
    others.map((name) => Bun.write(join(folder, name), randomBytes(4 * pieceLength))),
  );
  success(await torrent.verify.post());
  await waitFor(
    () => verifiedRecords(app.directory, source.id),
    (marks) => marks.length === 1 && marks.every(Boolean),
    8000,
  );
}, 60_000);

test("a completed file changed while Tofu was closed is reported and not seeded", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application();
  const path = await downloaded(app, source);
  await damageFile(path, 1);
  const later = new Date(Date.now() + 10_000);
  await utimes(path, later, later);
  const server = await app.start();
  const blocked = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.storageIssue !== null,
  );
  expect(blocked.storageIssue).toMatchObject({ kind: "modified-files" });
  expect(blocked.status).not.toBe("seeding");
});

test("incomplete shared data still fails its check after a restart", async () => {
  await using source = await peer(512 * 1024);
  await using app = await application();
  let server = await app.start();
  success(await server.client.settings.patch({ downloadLimit: 128 * 1024 }));
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => (torrent.downloaded ?? 0) > 0 && (torrent.progress ?? 1) < 1,
  );
  success(await server.client.torrents({ id: source.id }).pause.post({}));
  await server.stop();
  await link(join(app.downloadPath, source.filename), join(app.directory, "shared.mkv"));
  server = await app.start();
  success(await server.client.torrents({ id: source.id }).resume.post({}));
  const failed = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.error !== null,
  );
  expect(failed.status).not.toBe("seeding");
  expect(failed.progress).toBeLessThan(1);
});

test("a finished file whose date changes when it reaches a network share keeps seeding", async () => {
  await using source = await peer(4 * pieceLength);
  await using app = await application({ entry: "tests/helpers/servers/share-dates-server.ts" });
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await reaches(server, source.id, "seeding");
  await settledRecords(app.directory, source.id);
  await server.stop();
  server = await app.start();
  expect(await reaches(server, source.id, "seeding")).toMatchObject({
    error: null,
    storageIssue: null,
  });
  await recorded(app.directory, source.id);
});

test("a pack that arrives slowly on a network share downloads to the end", async () => {
  await using source = await peer(undefined, "Season", {
    files: { "1.mkv": randomBytes(pieceLength), "2.mkv": randomBytes(3 * 1024 * 1024) },
  });
  await using app = await application({ entry: "tests/helpers/servers/share-dates-server.ts" });
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 100 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const torrent = client.torrents({ id: source.id });
  await waitFor(
    async () => success(await torrent.get()),
    ({ files }) => files.some(({ progress }) => progress === 1),
    20_000,
  );
  const interruptedAt = Date.now();
  success(await torrent.pause.post());
  success(await torrent.resume.post());
  expect(Date.now() - interruptedAt).toBeLessThan(4000);
  const ended = await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    ({ status, storageIssue }) => status === "seeding" || storageIssue !== null,
    60_000,
  );
  expect(ended).toMatchObject({ error: null, status: "seeding", storageIssue: null });
}, 90_000);

test.skipIf(process.platform === "win32")(
  "a finished file that Tofu may only read is recorded as verified",
  async () => {
    await using source = await peer(4 * pieceLength);
    await using app = await application();
    const path = await downloaded(app, source);
    forgetVerification(app.directory, source.id);
    await chmod(path, 0o444);
    const server = await app.start();
    await reaches(server, source.id, "seeding");
    await recorded(app.directory, source.id);
  },
);

test.each([true, false])(
  "a finished file of a pack that is edited before Tofu records it is read again at the next start, with a storage check in between: %s",
  async (between) => {
    await using source = await peer(undefined, "Season", {
      files: {
        "1.mkv": randomBytes(pieceLength),
        "2.mkv": randomBytes(pieceLength),
        "3.mkv": randomBytes(8 * pieceLength),
      },
    });
    await using app = await application();
    let server = await app.start();
    const { client } = server;
    success(await client.settings.patch({ downloadLimit: 8 * 1024 }));
    success(await client.torrents.post({ paused: false, source: source.magnet }));
    const torrent = client.torrents({ id: source.id });
    await waitFor(
      async () => success(await torrent.get()),
      ({ files }) => (files[0]?.progress ?? 0) === 1,
    );
    success(await client.settings.patch({ downloadLimit: 1 }));
    await waitFor(
      () => Promise.resolve(verifiedRecords(app.directory, source.id)),
      (files) => files.length === 1,
      30_000,
    );
    const checkedAt = Date.now();
    success(await client.settings.patch({ downloadLimit: 4 * 1024 }));
    await waitFor(
      async () => success(await torrent.get()),
      ({ files }) => (files[1]?.progress ?? 0) === 1,
    );
    await damageFile(join(app.downloadPath, "Season", "2.mkv"), 1);
    expect(verifiedRecords(app.directory, source.id).length).toBe(1);
    if (between) {
      success(await client.settings.patch({ downloadLimit: 1 }));
      await waitFor(
        () => Promise.resolve(verifiedRecords(app.directory, source.id)),
        (files) => files.length === 2,
        30_000,
      );
      expect(success(await torrent.get()).progress).toBeLessThan(1);
      success(await client.settings.patch({ downloadLimit: -1 }));
    } else {
      success(await client.settings.patch({ downloadLimit: -1 }));
    }
    await reaches(server, source.id, "seeding");
    const finishedAt = Date.now();
    if (!between) {
      expect(finishedAt - checkedAt).toBeLessThan(10_000);
    }
    await settledRecords(app.directory, source.id);
    await waitFor(
      () => Promise.resolve(verifiedRecords(app.directory, source.id)),
      (files) => files.length === 3,
      30_000,
    );
    const records = JSON.parse(ownedFiles(app.directory, source.id)?.files ?? "[]") as {
      path: string;
      verified?: boolean;
    }[];
    const verifiedOf = (name: string) =>
      records.find((file) => file.path.endsWith(`/${name}`))?.verified;
    expect(verifiedOf("1.mkv")).toBe(true);
    expect(verifiedOf("3.mkv")).toBe(true);
    expect(verifiedOf("2.mkv")).not.toBe(true);
    await server.stop();
    server = await app.start();
    const ended = await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      ({ error, status }) => error !== null || status === "seeding",
      30_000,
    );
    expect(ended.status).not.toBe("seeding");
  },
  90_000,
);

test.each(["paused", "running"])(
  "files checked with Verify while %s are not read again at the next start",
  async (state) => {
    await using source = await peer(undefined, "Season", {
      files: {
        "Episode 1.mkv": randomBytes(4 * pieceLength),
        "Episode 2.mkv": randomBytes(4 * pieceLength),
      },
    });
    await using app = await application();
    const folder = await downloaded(app, source);
    let server = await app.start();
    await reaches(server, source.id, "seeding");
    const torrent = server.client.torrents({ id: source.id });
    if (state === "paused") {
      success(await torrent.pause.post());
    }
    success(await torrent.verify.post());
    await recorded(app.directory, source.id);
    success(await torrent.resume.post());
    await server.stop();

    await damageSilently(app.directory, source.id, {
      path: join(folder, "Episode 1.mkv"),
      position: 1,
    });
    server = await app.start();
    expect((await reaches(server, source.id, "seeding")).error).toBeNull();
  },
  60_000,
);
