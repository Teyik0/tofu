import { expect, test } from "bun:test";
import { chmod, rm } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";

import { defaultTorrentNetwork } from "../../src/api/modules/torrents/helpers/network-model";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { completedLibrary, largeEmptyFile, smallFile } from "../helpers/completed-library";
import { peer } from "../helpers/peer";
import { requestPiece } from "../helpers/piece-request";
import { waitFor } from "../helpers/poll";
import { damageSilently } from "../helpers/storage";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

const blockLength = 16_384;
const seedingMax = process.platform === "win32" ? 28 : 224;
const slowFiles = () =>
  process.platform === "win32"
    ? Array.from({ length: 12 }, () => largeEmptyFile(32))
    : Array.from({ length: 32 }, () => largeEmptyFile(128));

async function library(client: Client) {
  return success(await client.state.get({ query: { detail: "false" } })).torrents;
}

type Row = Awaited<ReturnType<typeof library>>[number];

const seeds = ({ status, waitingToSeed }: Row) => status === "seeding" || waitingToSeed;

async function waitForAll(client: Client, expected: (row: Row) => boolean) {
  await waitFor(
    async () =>
      (await library(client))
        .filter((row) => !expected(row))
        .map(({ error, name, progress, status }) => ({ error, name, progress, status })),
    (others) => others.length === 0,
    90_000,
  );
  return await library(client);
}

async function settled(client: Client, count: number) {
  return await waitFor(
    () => library(client),
    (torrents) =>
      torrents.length === count &&
      torrents.filter(({ status }) => status === "seeding").length === seedingMax &&
      torrents.every(seeds),
    120_000,
  );
}

async function delivers(client: Client, { bytes, id }: { bytes: Uint8Array; id: string }) {
  await waitFor(
    async () => success(await client.torrents({ id }).get()),
    ({ status }) => status === "seeding",
  );
  const { port } = success(await client.host.get()).session;
  const piece = await waitFor(
    async () => {
      const [answer] = await Promise.allSettled([
        requestPiece(port, id, { index: 0, length: bytes.length }),
      ]);
      return answer.status === "fulfilled" ? answer.value : null;
    },
    (value) => value !== null,
  );
  expect(piece).toEqual(bytes);
}

test.each([true, false])(
  "a restart checks every completed torrent of a library that cannot seed all at once, recorded as verified: %p",
  async (verified) => {
    await using source = await peer(64 * 1024);
    await using app = await application();
    const files = Array.from({ length: seedingMax + 16 }, smallFile);
    const torrents = await completedLibrary(app, files, { verified });
    const count = torrents.length + 1;
    const { client } = await app.start();
    const checked = await settled(client, count);
    const waiting = checked.filter(({ waitingToSeed }) => waitingToSeed);
    expect(waiting).toHaveLength(count - seedingMax);
    expect(new Set(waiting.map(({ status }) => status))).toEqual(new Set(["queued"]));
    expect(checked.filter(({ error, progress }) => error !== null || progress !== 1)).toEqual([]);
    const completion = new Map(checked.map(({ completedAt, id }) => [id, completedAt]));
    expect(new Set(completion.values()).size).toBe(1);

    const [first, second] = torrents.filter(({ id }) => waiting.some((row) => row.id === id));
    const running = torrents.find(({ id }) => !waiting.some((row) => row.id === id));
    if (!(first && second && running)) {
      throw new Error("The library has no torrent that waits and no torrent that seeds");
    }
    const before = success(await client.torrents({ id: first.id }).get());
    const active = success(await client.torrents({ id: running.id }).get());
    await waitFor(
      async () => success(await client.torrents({ id: running.id }).get()),
      ({ seedSeconds }) => seedSeconds > active.seedSeconds + 2,
    );
    const after = success(await client.torrents({ id: first.id }).get());
    expect(after).toMatchObject({
      activeSeconds: before.activeSeconds,
      seedIdleSeconds: before.seedIdleSeconds,
      seedSeconds: before.seedSeconds,
      status: "queued",
      waitingToSeed: true,
    });
    expectBytes(
      await client.torrents({ id: first.id }).files({ index: "0" }).content.get(),
      first.bytes,
    );

    success(await client.torrents.post({ paused: false, source: source.magnet }));
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      ({ completedAt, progress }) => progress === 1 && completedAt !== null,
      30_000,
    );

    success(await client.torrents({ id: second.id }).options.patch({ forceStart: true }));
    await delivers(client, second);

    const stopped = (await library(client)).filter(({ status }) => status === "seeding");
    await Promise.all(
      stopped
        .filter(({ id }) => id !== second.id)
        .slice(0, 24)
        .map(async ({ id }) => success(await client.torrents({ id }).pause.post({}))),
    );
    const last = torrents.at(-1);
    if (!last) {
      throw new Error("The library is empty");
    }
    await delivers(client, last);
    const kept = (await library(client)).filter(({ id }) => completion.has(id));
    expect(new Map(kept.map(({ completedAt, id }) => [id, completedAt]))).toEqual(completion);
  },
  240_000,
);

test("Force start, Resume and Verify check a torrent ahead of the others that wait for their turn", async () => {
  await using app = await application();
  const files = [
    ...slowFiles(),
    ...Array.from({ length: 8 }, () => largeEmptyFile(4160, blockLength)),
  ];
  const torrents = await completedLibrary(app, files, { verified: false });
  const { client } = await app.start();
  const waiting = (await library(client)).filter(
    ({ status, waitingToSeed }) => status === "queued" && !waitingToSeed,
  );
  const chosen = torrents.findLast(
    ({ id, pieceLength }) => pieceLength === blockLength && waiting.some((row) => row.id === id),
  );
  if (!chosen) {
    throw new Error("No torrent waits for its check");
  }
  expect(waiting.length).toBeGreaterThan(1);
  const checking = (await library(client)).filter(({ status }) => status === "checking");
  expect(checking.length).toBeLessThanOrEqual(Math.max(1, Math.min(4, availableParallelism() / 2)));
  success(await client.torrents({ id: chosen.id }).options.patch({ forceStart: true }));
  await delivers(client, chosen);
  success(await client.torrents({ id: chosen.id }).pause.post({}));
  success(await client.torrents({ id: chosen.id }).resume.post({}));
  await delivers(client, chosen);
  success(await client.torrents({ id: chosen.id }).verify.post());
  await delivers(client, chosen);
}, 120_000);

test("Resume moves a torrent that waits for its check ahead of the others", async () => {
  await using app = await application({ entry: "tests/helpers/servers/counted-checks-server.ts" });
  const torrents = await completedLibrary(app, slowFiles(), { verified: false });
  const output = join(app.directory, "state", "started-checks");
  await rm(output);
  const { client } = await app.start();
  const waiting = await waitFor(
    async () =>
      (await library(client)).filter(
        ({ status, waitingToSeed }) => status === "queued" && !waitingToSeed,
      ),
    ({ length }) => length > 0,
  );
  const chosen = torrents.findLast(({ id }) => waiting.some((row) => row.id === id));
  if (!chosen) {
    throw new Error("No torrent waits for its check");
  }
  const started = async () => (await Bun.file(output).text()).trim().split("\n");
  success(await client.torrents({ id: chosen.id }).resume.post({}));
  const before = (await started()).length;
  const checks = await waitFor(
    started,
    (paths) => paths.some((path) => path.endsWith(chosen.name)),
    60_000,
  );
  const position = checks.findIndex((path) => path.endsWith(chosen.name));
  expect(position).toBeLessThanOrEqual(before + 1);
}, 120_000);

test("downloads added and torrents verified while checks take every free place start by themselves", async () => {
  await using sources = new AsyncDisposableStack();
  const added = await Promise.all(
    ["First.bin", "Second.bin", "Third.bin"].map((name) => peer(64 * 1024, name)),
  );
  for (const source of added) {
    sources.use(source);
  }
  await using app = await application({ entry: "tests/helpers/servers/held-turns-server.ts" });
  const files = [...slowFiles(), ...Array.from({ length: seedingMax }, smallFile)];
  const torrents = await completedLibrary(app, files, { verified: false });
  const held = join(app.directory, "state", "held-turns");
  await Bun.write(held, "");
  const { client } = await app.start();
  const small = new Set(torrents.slice(-seedingMax).map(({ id }) => id));
  const waiting = await waitFor(
    async () =>
      (await library(client)).filter(
        ({ id, status, waitingToSeed }) => small.has(id) && status === "queued" && !waitingToSeed,
      ),
    ({ length }) => length >= 2,
  );
  const verified = waiting.slice(-2);
  await Promise.all([
    ...added.map(async ({ magnet }) =>
      success(await client.torrents.post({ paused: false, source: magnet })),
    ),
    ...verified.map(async ({ id }) => success(await client.torrents({ id }).verify.post())),
  ]);
  await rm(held);
  const ids = new Set([...added, ...verified].map(({ id }) => id));
  const rows = await waitForAll(
    client,
    (row) => !ids.has(row.id) || (row.progress === 1 && row.completedAt !== null && seeds(row)),
  );
  expect(rows.filter(({ id }) => ids.has(id))).toHaveLength(ids.size);
  expect(rows.filter(({ error }) => error !== null)).toEqual([]);
}, 120_000);

test("torrents whose files are damaged, missing or unreadable do not keep the others from being checked", async () => {
  await using app = await application();
  const files = Array.from({ length: 50 }, smallFile);
  const torrents = await completedLibrary(app, files, { verified: false });
  const broken = torrents.slice(0, 40);
  for (const [index, { id, name }] of broken.entries()) {
    const path = join(app.downloadPath, name);
    if (index % 4 === 3) {
      // biome-ignore lint/performance/noAwaitInLoops: Each file is damaged while the app is closed.
      await rm(path);
    } else if (index % 4 === 2 && process.platform !== "win32") {
      await chmod(path, 0o000);
    } else {
      await damageSilently(app.directory, id, { path, position: 1 });
    }
  }
  const { client } = await app.start();
  const brokenIds = new Set(broken.map(({ id }) => id));
  const rows = await waitForAll(client, ({ error, id, status }) =>
    brokenIds.has(id) ? error !== null : status === "seeding",
  );
  expect(rows).toHaveLength(torrents.length + 1);
}, 120_000);

test("quitting does not start the checks that still wait for their turn", async () => {
  await using app = await application({ entry: "tests/helpers/servers/counted-checks-server.ts" });
  await completedLibrary(app, slowFiles(), { verified: false });
  const output = join(app.directory, "state", "started-checks");
  await rm(output);
  const { client, stop } = await app.start();
  await waitFor(
    () => library(client),
    (torrents) =>
      torrents.some(({ status }) => status === "checking") &&
      torrents.some(({ status }) => status === "queued"),
  );
  const started = async () => (await Bun.file(output).text()).trim().split("\n").length;
  const before = await started();
  await stop();
  expect(await started()).toBeLessThanOrEqual(before + 4);
}, 120_000);

test("changing the network while torrents wait for their turn leaves none of them behind", async () => {
  await using app = await application();
  const files = Array.from({ length: seedingMax + 16 }, smallFile);
  const torrents = await completedLibrary(app, files, { verified: false });
  const { client } = await app.start();
  const network = {
    ...defaultTorrentNetwork,
    dht: false,
    lsd: false,
    natPmp: false,
    natUpnp: false,
  };
  success(await client.settings.patch({ network: { ...network, utp: false } }));
  await settled(client, torrents.length + 1);
  success(await client.settings.patch({ network }));
  success(await client.settings.patch({ network: { ...network, encryption: "required" } }));
  success(await client.settings.patch({ network }));
  const rows = await settled(client, torrents.length + 1);
  const last = torrents.findLast(({ id }) =>
    rows.some((row) => row.id === id && row.status === "seeding"),
  );
  if (!last) {
    throw new Error("No torrent seeds after the network change");
  }
  await delivers(client, last);
}, 180_000);
