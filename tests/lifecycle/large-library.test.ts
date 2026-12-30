import { expect, test } from "bun:test";

import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { completedLibrary, largeEmptyFile, smallFile } from "../helpers/completed-library";
import { peer } from "../helpers/peer";
import { requestPiece } from "../helpers/piece-request";
import { waitFor } from "../helpers/poll";

type Client = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>["client"];

const seedingMax = process.platform === "win32" ? 28 : 224;

async function library(client: Client) {
  return success(await client.state.get({ query: { detail: "false" } })).torrents;
}

async function settled(client: Client, count: number) {
  return await waitFor(
    () => library(client),
    (torrents) =>
      torrents.length === count &&
      torrents.filter(({ status }) => status === "seeding").length === seedingMax &&
      torrents.every(({ status, waitingToSeed }) => status === "seeding" || waitingToSeed),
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

test.skipIf(process.platform === "win32")(
  "Force start, Resume and Verify check a torrent ahead of the others that wait for their turn",
  async () => {
    await using app = await application();
    const files = [...Array.from({ length: 32 }, () => largeEmptyFile(256)), smallFile()];
    const torrents = await completedLibrary(app, files, { verified: false });
    const { client } = await app.start();
    const small = torrents.at(-1);
    if (!small) {
      throw new Error("The library is empty");
    }
    const waiting = (await library(client)).filter(
      ({ id, status, waitingToSeed }) => status === "queued" && !waitingToSeed && id !== small.id,
    );
    expect(waiting.length).toBeGreaterThan(0);
    expect(success(await client.torrents({ id: small.id }).get())).toMatchObject({
      status: "queued",
      waitingToSeed: false,
    });
    success(await client.torrents({ id: small.id }).options.patch({ forceStart: true }));
    await delivers(client, small);
    success(await client.torrents({ id: small.id }).pause.post({}));
    success(await client.torrents({ id: small.id }).resume.post({}));
    await delivers(client, small);
    success(await client.torrents({ id: small.id }).verify.post());
    await delivers(client, small);
    const others = await library(client);
    expect(others.filter(({ status }) => status === "queued").length).toBeGreaterThan(0);
  },
  120_000,
);
