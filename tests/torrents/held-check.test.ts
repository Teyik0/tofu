import { expect, test } from "bun:test";
import { closeSync, existsSync, openSync, writeSync } from "node:fs";
import { rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored, storedTorrent } from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { settledRecords, verifiedRecords } from "../helpers/storage";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];
type Source = Awaited<ReturnType<typeof peer>>;

const length = 65_536;
const entry = "tests/helpers/servers/share-dates-server.ts";
const changedMessage =
  "A finished file was changed after its download. To keep your version, move it to another folder first. Then use Repair download.";
const bigLength = 256 * 1024 * 1024;
const bigLimit = 32 * 1024 * 1024;

function records(directory: string, id: string) {
  return (JSON.parse(storedTorrent(directory, id).value) as StoredEntry).storageFiles ?? [];
}

function recordOf(directory: string, id: string, name: string) {
  return records(directory, id).find((file) => file.path.endsWith(`/${name}`));
}

async function waitComplete(directory: string, id: string, name: string, timeout = 120_000) {
  await waitFor(
    () => Promise.resolve(records(directory, id)),
    (files) => files.some((file) => file.path.endsWith(`/${name}`) && file.complete),
    timeout,
  );
}

async function seeds(client: Client, id: string, timeout = 120_000) {
  return await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ status }) => status === "seeding",
    timeout,
  );
}

async function allVerified(directory: string, id: string, timeout = 90_000) {
  await waitFor(
    () => Promise.resolve(verifiedRecords(directory, id)),
    (files) => files.length > 0 && files.every(Boolean),
    timeout,
  );
}

function writeAt(path: string, position: number, value: number) {
  const descriptor = openSync(path, "r+");
  try {
    writeSync(descriptor, Buffer.from([value]), 0, 1, position);
  } finally {
    closeSync(descriptor);
  }
}

function editedCopy(original: Buffer, position: number) {
  const edited = Buffer.from(original);
  // biome-ignore lint/suspicious/noBitwiseOperators: Invert one byte to make a visible same-size edit.
  edited.writeUInt8(original.readUInt8(position) ^ 0xff, position);
  return edited;
}

async function redate(path: string) {
  const later = new Date(Date.now() + 5000);
  await utimes(path, later, later);
}

async function fileEquals(path: string, bytes: Buffer) {
  return Buffer.from(await Bun.file(path).bytes()).equals(bytes);
}

async function connectPeer(client: Client, source: Source) {
  await waitFor(
    async () =>
      (await client.torrents({ id: source.id }).peers.post({ peer: source.address })).status,
    (status) => status === 200,
    20_000,
  );
}

async function addPaused(
  client: Client,
  source: Source,
  options: { skip?: number[]; strategy?: "sequential" } = {},
) {
  success(
    await client.torrents.file.post({
      file: new File([new Uint8Array(source.torrentFile)], "source.torrent"),
      paused: "true",
    }),
  );
  if (options.strategy) {
    success(await client.torrents({ id: source.id }).options.patch({ strategy: options.strategy }));
  }
  for (const index of options.skip ?? []) {
    success(
      // biome-ignore lint/performance/noAwaitInLoops: Each file priority change is serialized by the torrent.
      await client
        .torrents({ id: source.id })
        .files({ index: String(index) })
        .put({
          priority: "skip",
        }),
    );
  }
}

async function startPack(
  client: Client,
  source: Source,
  options: { limit: number; skip?: number[]; strategy?: "sequential" },
) {
  success(await client.settings.patch({ downloadLimit: options.limit }));
  await addPaused(client, source, options);
  success(await client.torrents({ id: source.id }).resume.post());
  await connectPeer(client, source);
}

async function waitFirstDone(
  client: Client,
  id: string,
  first = "1.mkv",
  second = "2.mkv",
  timeout = 120_000,
) {
  await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ files }) => {
      const one = files.find((file) => file.name === first);
      const two = files.find((file) => file.name === second);
      return one?.progress === 1 && (two?.progress ?? 1) < 1;
    },
    timeout,
  );
}

async function waitFlushStarted(directory: string, name: string) {
  const flushes = Bun.file(join(directory, "state", "started-flushes"));
  await waitFor(
    async () => ((await flushes.exists()) ? await flushes.text() : ""),
    (paths) => paths.includes(name),
    120_000,
  );
}

test.each(["before", "during"] as const)(
  "a finished file whose first flush failed is never trusted at the end or at the next start (%s the end)",
  async (moment) => {
    const first = Buffer.alloc(length, 1);
    const second = Buffer.alloc(128 * length, 2);
    await using source = await peer(undefined, "Season", {
      files: { "1 Unwritten.mkv": first, "2.mkv": second },
    });
    await using app = await application({ entry });
    let server = await app.start();
    let { client } = server;
    await startPack(client, source, { limit: 2 * length, strategy: "sequential" });
    await waitFirstDone(client, source.id, "1 Unwritten.mkv");
    const firstPath = join(app.downloadPath, "Season", "1 Unwritten.mkv");
    await waitFlushStarted(app.directory, "1 Unwritten.mkv");
    const edited = editedCopy(first, 1);
    writeAt(firstPath, 1, edited.readUInt8(1));
    if (moment === "before") {
      await Bun.sleep(7000);
    }
    success(await client.settings.patch({ downloadLimit: -1 }));
    await seeds(client, source.id);
    await settledRecords(app.directory, source.id);
    expect(recordOf(app.directory, source.id, "1 Unwritten.mkv")?.verified).toBe(false);
    await server.stop();
    server = await app.start();
    ({ client } = server);
    const checked = await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      ({ error, status }) => error !== null || status === "seeding",
      120_000,
    );
    expect(checked.status).not.toBe("seeding");
    expect(checked.error).not.toBeNull();
  },
  240_000,
);

test("a finished file whose first flush failed is read once at the next start and trusted after that", async () => {
  const first = Buffer.alloc(length, 1);
  const second = Buffer.alloc(128 * length, 2);
  await using source = await peer(undefined, "Season", {
    files: { "1 Unwritten.mkv": first, "2.mkv": second },
  });
  await using app = await application({ entry });
  let server = await app.start();
  let { client } = server;
  await startPack(client, source, { limit: 2 * length, strategy: "sequential" });
  await waitFirstDone(client, source.id, "1 Unwritten.mkv");
  const firstPath = join(app.downloadPath, "Season", "1 Unwritten.mkv");
  const secondPath = join(app.downloadPath, "Season", "2.mkv");
  await waitFlushStarted(app.directory, "1 Unwritten.mkv");
  await Bun.sleep(7000);
  success(await client.settings.patch({ downloadLimit: -1 }));
  await seeds(client, source.id);
  await settledRecords(app.directory, source.id);
  expect(recordOf(app.directory, source.id, "1 Unwritten.mkv")?.verified).toBe(false);
  await server.stop();
  server = await app.start();
  ({ client } = server);
  await seeds(client, source.id);
  await allVerified(app.directory, source.id);
  expect(await fileEquals(firstPath, first)).toBe(true);
  expect(await fileEquals(secondPath, second)).toBe(true);
  await server.stop();
  const quietly = editedCopy(first, 1);
  writeAt(firstPath, 1, quietly.readUInt8(1));
  const written = await stat(firstPath);
  changeStored(app.directory, source.id, (stored) => {
    const record = stored.storageFiles?.find((file) => file.path.endsWith("/1 Unwritten.mkv"));
    if (record) {
      record.mtimeMs = written.mtimeMs;
    }
  });
  server = await app.start();
  ({ client } = server);
  const trusted = await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    ({ error, status }) => error !== null || status === "seeding",
    120_000,
  );
  expect(trusted).toMatchObject({ error: null, status: "seeding", storageIssue: null });
}, 240_000);

test.each(["paused", "stopped", "shared"] as const)(
  "an edited finished file of an unfinished pack stops its torrent and keeps the edit (%s)",
  async (moment) => {
    const first = moment === "shared" ? Buffer.alloc(16_384 + 100, 1) : Buffer.alloc(length, 1);
    const second = Buffer.alloc(128 * length, 2);
    await using source = await peer(undefined, "Season", {
      files: { "1.mkv": first, "2.mkv": second },
    });
    await using app = await application({ entry });
    let server = await app.start();
    let { client } = server;
    const torrent = () => client.torrents({ id: source.id });
    await startPack(client, source, { limit: 2 * length, strategy: "sequential" });
    await waitFirstDone(client, source.id);
    if (moment === "shared") {
      await waitFor(
        async () => success(await torrent().get()),
        ({ files }) => (files.find((file) => file.name === "2.mkv")?.downloaded ?? 0) >= 16_384,
        60_000,
      );
    }
    await waitComplete(app.directory, source.id, "1.mkv");
    const firstPath = join(app.downloadPath, "Season", "1.mkv");
    const secondPath = join(app.downloadPath, "Season", "2.mkv");
    const position = moment === "shared" ? 16_384 + 50 : 50;
    const edited = editedCopy(first, position);
    if (moment !== "stopped") {
      success(await torrent().pause.post());
    }
    writeAt(firstPath, position, edited.readUInt8(position));
    await redate(firstPath);
    if (moment === "stopped") {
      await server.stop();
      server = await app.start();
      ({ client } = server);
    } else {
      success(await torrent().resume.post());
    }
    const stopped = await waitFor(
      async () => success(await torrent().get()),
      ({ storageIssue }) => storageIssue?.kind === "modified-files",
      120_000,
    );
    expect(success(await torrent().host.get()).storageIssue?.message).toBe(changedMessage);
    expect(stopped).toMatchObject({ error: changedMessage });
    expect(stopped.status).not.toBe("seeding");
    await Bun.sleep(3000);
    expect(await fileEquals(firstPath, edited)).toBe(true);
    writeAt(firstPath, position, first.readUInt8(position));
    success(await client.settings.patch({ downloadLimit: -1 }));
    success(await torrent().verify.post());
    const cleared = await seeds(client, source.id);
    expect(cleared).toMatchObject({ error: null, progress: 1, storageIssue: null });
    expect(await fileEquals(firstPath, first)).toBe(true);
    expect(await fileEquals(secondPath, second)).toBe(true);
  },
  240_000,
);

test.each(["paused", "stopped"] as const)(
  "a healthy finished file whose date moved continues with its priorities (%s)",
  async (moment) => {
    const first = Buffer.alloc(length, 1);
    const second = Buffer.alloc(96 * length, 2);
    const third = Buffer.alloc(length, 3);
    await using source = await peer(undefined, "Season", {
      files: { "1.mkv": first, "2.mkv": second, "3.mkv": third },
    });
    await using app = await application({ entry });
    let server = await app.start();
    let { client } = server;
    const torrent = () => client.torrents({ id: source.id });
    success(await client.settings.patch({ downloadLimit: 2 * length }));
    await addPaused(client, source, { skip: [2], strategy: "sequential" });
    success(await torrent().options.patch({ firstLastPriority: true }));
    success(await torrent().resume.post());
    await connectPeer(client, source);
    await waitFirstDone(client, source.id);
    await waitComplete(app.directory, source.id, "1.mkv");
    const firstPath = join(app.downloadPath, "Season", "1.mkv");
    const secondPath = join(app.downloadPath, "Season", "2.mkv");
    const thirdPath = join(app.downloadPath, "Season", "3.mkv");
    if (moment === "paused") {
      success(await torrent().pause.post());
    } else {
      await server.stop();
    }
    await redate(firstPath);
    if (moment === "paused") {
      success(await torrent().resume.post());
    } else {
      server = await app.start();
      ({ client } = server);
    }
    success(await client.settings.patch({ downloadLimit: -1 }));
    const done = await seeds(client, source.id);
    expect(done).toMatchObject({
      error: null,
      firstLastPriority: true,
      storageIssue: null,
    });
    expect(done.status).toBe("seeding");
    expect(await fileEquals(firstPath, first)).toBe(true);
    expect(await fileEquals(secondPath, second)).toBe(true);
    expect(existsSync(thirdPath)).toBe(false);
    expect(done.files.find((file) => file.name === "3.mkv")?.priority).toBe("skip");
  },
  240_000,
);

test.each(["paused", "quit"] as const)(
  "pausing or quitting during the held check runs the check again and still finds the edit (%s)",
  async (cut) => {
    const first = Buffer.alloc(bigLength, 1);
    const second = Buffer.alloc(16 * 1024 * 1024, 2);
    await using source = await peer(undefined, "Season", {
      files: { "1.mkv": first, "2.mkv": second },
    });
    await using app = await application({ entry });
    let server = await app.start();
    let { client } = server;
    const torrent = () => client.torrents({ id: source.id });
    await startPack(client, source, { limit: bigLimit, strategy: "sequential" });
    await waitFirstDone(client, source.id);
    success(await torrent().pause.post());
    await waitComplete(app.directory, source.id, "1.mkv", 180_000);
    const firstPath = join(app.downloadPath, "Season", "1.mkv");
    const edited = editedCopy(first, 1);
    writeAt(firstPath, 1, edited.readUInt8(1));
    await redate(firstPath);
    const longCheck = join(app.directory, "state", "long-check");
    await Bun.write(longCheck, "");
    success(await torrent().resume.post());
    await waitFor(
      async () => success(await torrent().get()),
      ({ progress, status }) => status === "checking" && (progress ?? 0) > 0 && (progress ?? 1) < 1,
      120_000,
    );
    if (cut === "paused") {
      success(await torrent().pause.post());
      const paused = success(await torrent().get());
      expect(paused).toMatchObject({ status: "paused", storageIssue: null });
      await rm(longCheck);
      success(await torrent().resume.post());
    } else {
      await server.stop();
      await rm(longCheck);
      server = await app.start();
      ({ client } = server);
    }
    const stopped = await waitFor(
      async () => success(await torrent().get()),
      ({ storageIssue }) => storageIssue?.kind === "modified-files",
      180_000,
    );
    expect(success(await torrent().host.get()).storageIssue?.message).toBe(changedMessage);
    expect(stopped.status).not.toBe("seeding");
    expect(await fileEquals(firstPath, edited)).toBe(true);
  },
  360_000,
);

async function makePack(
  name: string,
  firstFill: number,
  secondFill: number,
  secondSize = 128 * length,
) {
  const first = Buffer.alloc(length, firstFill);
  const second = Buffer.alloc(secondSize, secondFill);
  const source = await peer(undefined, name, { files: { "1.mkv": first, "2.mkv": second } });
  return { first, second, source };
}

test("three held packs download one at a time under a one-download queue", async () => {
  await using resources = new AsyncDisposableStack();
  const packs: Awaited<ReturnType<typeof makePack>>[] = [];
  for (const [name, fill] of [
    ["Pack One", 1],
    ["Pack Two", 2],
    ["Pack Three", 3],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: Three independent fixtures are created in order.
    const pack = await makePack(name, fill, fill + 10);
    resources.use(pack.source);
    packs.push(pack);
  }
  await using app = await application({ entry });
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 6 * length }));
  for (const { source } of packs) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is added paused in library order.
    await addPaused(client, source, { strategy: "sequential" });
  }
  for (const { source } of packs) {
    // biome-ignore lint/performance/noAwaitInLoops: Each queued torrent is resumed in library order.
    success(await client.torrents({ id: source.id }).resume.post());
    await connectPeer(client, source);
  }
  await Promise.all(
    packs.map(async ({ source }, index) => {
      await waitFirstDone(client, source.id);
      await waitComplete(app.directory, source.id, "1.mkv");
      const path = join(app.downloadPath, `Pack ${["One", "Two", "Three"][index]}`, "1.mkv");
      success(await client.torrents({ id: source.id }).pause.post());
      await redate(path);
    }),
  );
  success(
    await client.settings.patch({
      downloadLimit: 16 * length,
      queue: { enabled: true, maxActive: 4, maxDownloads: 1, maxSeeds: 3 },
    }),
  );
  for (const { source } of packs) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is resumed in library order.
    success(await client.torrents({ id: source.id }).resume.post());
  }
  let activeAtOnce = 0;
  let sawQueuedBehind = false;
  let allSeeding = false;
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    // biome-ignore lint/performance/noAwaitInLoops: The queue advances between observations.
    const details = await Promise.all(
      packs.map(async ({ source }) => success(await client.torrents({ id: source.id }).get())),
    );
    const statuses = details.map(({ status }) => status);
    const active = statuses.filter(
      (status) => status !== "seeding" && status !== "queued" && status !== "paused",
    ).length;
    activeAtOnce = Math.max(activeAtOnce, active);
    if (
      (statuses[0] === "checking" || statuses[0] === "downloading") &&
      statuses[1] === "queued" &&
      statuses[2] === "queued"
    ) {
      sawQueuedBehind = true;
    }
    if (
      details.every(
        ({ error, status, storageIssue }) =>
          status === "seeding" && storageIssue === null && error === null,
      )
    ) {
      allSeeding = true;
      break;
    }
    await Bun.sleep(50);
  }
  expect(allSeeding).toBe(true);
  expect(activeAtOnce).toBeLessThanOrEqual(1);
  expect(sawQueuedBehind).toBe(true);
  for (const [index, { first, second, source }] of packs.entries()) {
    const folder = join(app.downloadPath, `Pack ${["One", "Two", "Three"][index]}`);
    // biome-ignore lint/performance/noAwaitInLoops: Each pack is compared after the queue empties.
    expect(await fileEquals(join(folder, "1.mkv"), first)).toBe(true);
    expect(await fileEquals(join(folder, "2.mkv"), second)).toBe(true);
    expect(success(await client.torrents({ id: source.id }).get())).toMatchObject({
      error: null,
      progress: 1,
      storageIssue: null,
    });
  }
}, 300_000);

test("an edited held pack at the front of the queue stops and the next pack takes its place", async () => {
  const editedPack = await makePack("Edited Pack", 4, 14);
  await using editedSource = editedPack.source;
  const healthyPack = await makePack("Healthy Pack", 5, 15);
  await using healthySource = healthyPack.source;
  const packs = [editedPack, healthyPack];
  await using app = await application({ entry });
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 4 * length }));
  for (const { source } of packs) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is added paused in library order.
    await addPaused(client, source, { strategy: "sequential" });
  }
  for (const { source } of packs) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is resumed in library order.
    success(await client.torrents({ id: source.id }).resume.post());
    await connectPeer(client, source);
  }
  await Promise.all(
    packs.map(async ({ source }) => {
      await waitFirstDone(client, source.id);
      await waitComplete(app.directory, source.id, "1.mkv");
      success(await client.torrents({ id: source.id }).pause.post());
    }),
  );
  const editedPath = join(app.downloadPath, "Edited Pack", "1.mkv");
  const healthyFirstPath = join(app.downloadPath, "Healthy Pack", "1.mkv");
  const healthySecondPath = join(app.downloadPath, "Healthy Pack", "2.mkv");
  const edited = editedCopy(editedPack.first, 1);
  writeAt(editedPath, 1, edited.readUInt8(1));
  await redate(editedPath);
  await redate(healthyFirstPath);
  success(
    await client.settings.patch({
      downloadLimit: -1,
      queue: { enabled: true, maxActive: 4, maxDownloads: 1, maxSeeds: 2 },
    }),
  );
  for (const { source } of packs) {
    // biome-ignore lint/performance/noAwaitInLoops: Each torrent is resumed in library order.
    success(await client.torrents({ id: source.id }).resume.post());
  }
  const editedStopped = await waitFor(
    async () => success(await client.torrents({ id: editedSource.id }).get()),
    ({ storageIssue }) => storageIssue?.kind === "modified-files",
    120_000,
  );
  expect(
    success(await client.torrents({ id: editedSource.id }).host.get()).storageIssue?.message,
  ).toBe(changedMessage);
  expect(editedStopped).toMatchObject({ error: changedMessage });
  expect(editedStopped.status).not.toBe("seeding");
  expect(await fileEquals(editedPath, edited)).toBe(true);
  const healthyDone = await seeds(client, healthySource.id);
  expect(healthyDone).toMatchObject({ error: null, progress: 1, storageIssue: null });
  expect(await fileEquals(healthyFirstPath, healthyPack.first)).toBe(true);
  expect(await fileEquals(healthySecondPath, healthyPack.second)).toBe(true);
}, 300_000);

test("after a healthy held check is released, an unticked file stays undownloaded and the pack reaches its end", async () => {
  const first = Buffer.alloc(length, 1);
  const second = Buffer.alloc(96 * length, 2);
  const third = Buffer.alloc(length, 3);
  await using source = await peer(undefined, "Season", {
    files: { "1.mkv": first, "2.mkv": second, "3.mkv": third },
  });
  await using app = await application({ entry });
  const { client } = await app.start();
  const torrent = () => client.torrents({ id: source.id });
  success(await client.settings.patch({ downloadLimit: 2 * length }));
  await addPaused(client, source, { skip: [2], strategy: "sequential" });
  success(await torrent().resume.post());
  await connectPeer(client, source);
  await waitFirstDone(client, source.id);
  await waitComplete(app.directory, source.id, "1.mkv");
  const firstPath = join(app.downloadPath, "Season", "1.mkv");
  const secondPath = join(app.downloadPath, "Season", "2.mkv");
  const thirdPath = join(app.downloadPath, "Season", "3.mkv");
  success(await torrent().pause.post());
  await redate(firstPath);
  success(await torrent().resume.post());
  success(await client.settings.patch({ downloadLimit: -1 }));
  const done = await seeds(client, source.id);
  expect(done).toMatchObject({ error: null, storageIssue: null });
  expect(done.status).toBe("seeding");
  expect(await fileEquals(firstPath, first)).toBe(true);
  expect(await fileEquals(secondPath, second)).toBe(true);
  expect(existsSync(thirdPath)).toBe(false);
}, 240_000);
