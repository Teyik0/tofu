import { expect, test } from "bun:test";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { completedLibrary, smallFile } from "../helpers/completed-library";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { recordError } from "../helpers/storage";

const startedMax = 8;

test("finished torrents above the limit of the engine wait without an error and make room for a download", async () => {
  await using source = await peer(64 * 1024);
  await using app = await application({ entry: "tests/helpers/servers/few-started-server.ts" });
  const files = Array.from({ length: startedMax + 4 }, smallFile);
  const torrents = await completedLibrary(app, files, { verified: true });
  for (const { id } of [...torrents.slice(0, 1), ...torrents.slice(-1)]) {
    recordError(join(app.directory, "state", "tofu.sqlite"), id, "Error: TransferCapacityExceeded");
  }
  const { client } = await app.start();
  const settled = async (count: number) =>
    await waitFor(
      async () => success(await client.state.get({ query: { detail: "false" } })).torrents,
      (all) =>
        all.length === count &&
        all.filter(({ status }) => status === "seeding").length === startedMax &&
        all.every(({ status, waitingToSeed }) => status === "seeding" || waitingToSeed),
      30_000,
    );
  const rows = await settled(torrents.length + 1);
  expect(rows.filter(({ error, progress }) => error !== null || progress !== 1)).toEqual([]);
  const waiting = () => rows.filter(({ waitingToSeed }) => waitingToSeed).map(({ id }) => id);
  expect(waiting()).toEqual(torrents.slice(startedMax - 1).map(({ id }) => id));

  const [first] = waiting();
  if (!first) {
    throw new Error("No torrent waits to seed");
  }
  success(await client.torrents({ id: first }).options.patch({ forceStart: true }));
  const forced = await settled(torrents.length + 1);
  expect(forced.find(({ id }) => id === first)).toMatchObject({ status: "seeding" });

  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    ({ completedAt, progress }) => progress === 1 && completedAt !== null,
    30_000,
  );
  const finished = await settled(torrents.length + 2);
  expect(finished.filter(({ error }) => error !== null)).toEqual([]);

  const running = finished.find(({ id, status }) => status === "seeding" && id !== first);
  if (!running) {
    throw new Error("No torrent seeds");
  }
  success(await client.torrents({ id: running.id }).pause.post({}));
  const replaced = await waitFor(
    async () => success(await client.state.get({ query: { detail: "false" } })).torrents,
    (all) => all.filter(({ status }) => status === "seeding").length === startedMax,
    30_000,
  );
  expect(replaced.find(({ id }) => id === running.id)).toMatchObject({ status: "paused" });
}, 120_000);
