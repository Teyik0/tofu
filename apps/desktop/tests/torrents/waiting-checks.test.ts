import { expect, test } from "bun:test";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

const entry = "tests/helpers/servers/held-check-server.ts";
const checkpointInterval = 5000;

type App = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<App["start"]>>;
type Source = Awaited<ReturnType<typeof peer>>;

async function torrent({ client }: Server, { id }: Source) {
  return success(await client.torrents({ id }).get());
}

async function seed(server: Server, sources: Source[]) {
  for (const source of sources) {
    // biome-ignore lint/performance/noAwaitInLoops: The order of additions is the queue order.
    success(await server.client.torrents.post({ paused: false, source: source.magnet }));
    await waitFor(
      () => torrent(server, source),
      ({ status }) => status === "seeding",
    );
  }
}

function marker(app: App, name: "held-check" | "held-start" | "moving-check") {
  const path = join(app.directory, "state", name);
  return { hold: () => Bun.write(path, ""), release: () => rm(path) };
}

async function damage(app: App, { bytes, filename }: Source) {
  await Bun.write(join(app.downloadPath, filename), new Uint8Array(bytes.length));
}

async function waits(server: Server, sources: Source[]) {
  return await Promise.all(
    sources.map(async (source) => (await torrent(server, source)).awaitingVerification),
  );
}

test.each([
  ["quitting", (server: Server) => server.stop()],
  [
    "a crash",
    async (server: Server) => {
      await Bun.sleep(checkpointInterval + 1500);
      await server.kill();
    },
  ],
])(
  "checks that wait or run survive %s, in their order, and run once",
  async (_, end) => {
    await using first = await peer(undefined, "First.mkv");
    await using second = await peer(undefined, "Second.mkv");
    await using third = await peer(undefined, "Third.mkv");
    await using app = await application({ entry });
    let server = await app.start();
    await seed(server, [first, second, third]);
    const ids = [third.id, first.id, second.id];
    success(await server.client.bulk.post({ action: "pause", ids }));
    await Promise.all([damage(app, first), damage(app, third)]);
    const [check, moving] = [marker(app, "held-check"), marker(app, "moving-check")];
    await Promise.all([check.hold(), moving.hold()]);
    success(await server.client.bulk.post({ action: "verify", ids }));
    await waitFor(
      () => torrent(server, third),
      ({ status }) => status === "checking",
    );
    expect(await waits(server, [third, first, second])).toEqual([false, true, true]);
    await end(server);

    server = await app.start();
    await waitFor(
      () => torrent(server, third),
      ({ status }) => status === "checking",
    );
    expect(await waits(server, [third, first, second])).toEqual([false, true, true]);
    await check.release();
    await waitFor(
      () => waits(server, [third, first, second]),
      (waiting) => !waiting.includes(true),
    );
    const checked = await waitFor(
      () => Promise.all([third, first, second].map((source) => torrent(server, source))),
      (torrents) => torrents.every(({ status }) => status === "paused"),
    );
    expect(checked).toMatchObject([
      { progress: 0, storageIssue: { kind: "modified-files" }, verificationError: null },
      { progress: 0, storageIssue: { kind: "modified-files" }, verificationError: null },
      { progress: 1, storageIssue: null, verificationError: null },
    ]);
    await check.hold();
    await server.stop();

    server = await app.start();
    await Bun.sleep(1000);
    expect(
      await Promise.all(
        [third, first, second].map(async (source) => {
          const { awaitingVerification, status } = await torrent(server, source);
          return { awaitingVerification, status };
        }),
      ),
    ).toEqual(Array.from({ length: 3 }, () => ({ awaitingVerification: false, status: "paused" })));
  },
  90_000,
);

test("a waiting check outlasts the check that a running torrent makes at its start", async () => {
  await using first = await peer(undefined, "First.mkv");
  await using second = await peer(undefined, "Second.mkv");
  await using app = await application({ entry });
  let server = await app.start();
  await seed(server, [first, second]);
  const [check, moving] = [marker(app, "held-check"), marker(app, "moving-check")];
  const start = marker(app, "held-start");
  await Promise.all([check.hold(), moving.hold()]);
  success(await server.client.bulk.post({ action: "verify", ids: [first.id, second.id] }));
  await waitFor(
    () => torrent(server, second),
    ({ awaitingVerification }) => awaitingVerification,
  );
  await start.hold();
  await server.stop();

  server = await app.start();
  await Bun.sleep(1000);
  expect(await torrent(server, second)).toMatchObject({
    awaitingVerification: true,
    status: "checking",
  });
  await start.release();
  const turns = await waitFor(
    () => Promise.all([first, second].map((source) => torrent(server, source))),
    (torrents) =>
      torrents.some(
        ({ awaitingVerification, status }) => !awaitingVerification && status === "checking",
      ) && torrents.some(({ status }) => status === "seeding"),
  );
  expect(turns.find(({ status }) => status === "seeding")).toMatchObject({
    awaitingVerification: true,
  });
  await check.release();
  const seeding = await waitFor(
    () => Promise.all([first, second].map((source) => torrent(server, source))),
    (torrents) =>
      torrents.every(
        ({ awaitingVerification, status }) => !awaitingVerification && status === "seeding",
      ),
  );
  expect(seeding).toMatchObject([
    { progress: 1, verificationError: null },
    { progress: 1, verificationError: null },
  ]);
}, 90_000);

test("a waiting check whose folder is missing after a restart says so and lets the others run", async () => {
  await using first = await peer(undefined, "First.mkv");
  await using second = await peer(undefined, "Second.mkv");
  await using app = await application({ entry });
  let server = await app.start();
  const drive = join(app.directory, "drive");
  const destination = success(
    await server.client.destinations.post({ downloadPath: drive, name: "Drive" }),
  );
  success(
    await server.client.torrents.post({
      destinationId: destination.id,
      paused: false,
      source: first.magnet,
    }),
  );
  await waitFor(
    () => torrent(server, first),
    ({ status }) => status === "seeding",
  );
  await seed(server, [second]);
  const ids = [first.id, second.id];
  success(await server.client.bulk.post({ action: "pause", ids }));
  await damage(app, second);
  const [check, moving] = [marker(app, "held-check"), marker(app, "moving-check")];
  await Promise.all([check.hold(), moving.hold()]);
  success(await server.client.bulk.post({ action: "verify", ids }));
  await waitFor(
    () => waits(server, [first, second]),
    ([running, waiting]) => running === false && waiting === true,
  );
  await server.stop();
  await rename(drive, `${drive}-away`);
  await check.release();

  server = await app.start();
  const [missing, checked] = await waitFor(
    () => Promise.all([first, second].map((source) => torrent(server, source))),
    (torrents) =>
      torrents.every(
        ({ awaitingVerification, status }) => !awaitingVerification && status === "paused",
      ),
  );
  const usual =
    "The torrent destination is unavailable. Reconnect the original storage or locate the files.";
  expect(missing).toMatchObject({
    error: usual,
    storageIssue: { kind: "storage-unavailable" },
    verificationError: usual,
  });
  expect(checked).toMatchObject({ progress: 0, storageIssue: { kind: "modified-files" } });
}, 60_000);
