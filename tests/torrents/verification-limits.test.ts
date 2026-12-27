import { expect, test } from "bun:test";
import { rename, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { changeStorageDevice, recordError, storageDevice } from "../helpers/storage";

type Server = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>;

const stopped = "Verification stopped before completion";

type Application = Awaited<ReturnType<typeof application>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const entry = "tests/helpers/servers/held-check-server.ts";

function reaches({ client }: Server, { id }: Peer, status: string) {
  return waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === status,
  );
}

async function holdChecks(app: Application, server: Server, source: Peer) {
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await reaches(server, source, "seeding");
  const held = join(app.directory, "state", "held-check");
  const moving = join(app.directory, "state", "moving-check");
  await Bun.write(moving, "");
  await Bun.write(held, "");
  return { held, moving, torrent: server.client.torrents({ id: source.id }) };
}

test("a verification stops after a minute without progress, never because it is long", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  const server = await app.start();
  const { held, moving, torrent } = await holdChecks(app, server, source);
  success(await server.client.bulk.post({ action: "verify", ids: [source.id] }));
  await reaches(server, source, "checking");
  await Bun.sleep(4000);
  expect(success(await torrent.get())).toMatchObject({
    status: "checking",
    verificationError: null,
  });

  await rm(moving);
  const failed = await waitFor(
    async () => success(await torrent.get()),
    ({ verificationError }) => verificationError !== null,
  );
  expect(failed.verificationError).toBe("Verification stopped after 60 seconds without progress");

  await rm(held);
  success(await torrent.verify.post());
  expect(success(await torrent.get())).toMatchObject({ progress: 1, verificationError: null });
}, 60_000);

test("a second verification and other changes are refused at once during a verification", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  const server = await app.start();
  const { held, torrent } = await holdChecks(app, server, source);
  const verification = torrent.verify.post();
  await reaches(server, source, "checking");
  expect((await torrent.verify.post()).status).toBe(409);
  const refused = await torrent.options.patch({ forceStart: true });
  expect(refused.error?.value).toMatchObject({
    detail: "Wait for the verification to finish, or pause the torrent to stop it",
  });
  await rm(held);
  success(await verification);
}, 60_000);

test.each([
  [
    "pausing",
    async ({ client }: Server, id: string) => {
      success(await client.torrents({ id }).pause.post());
      expect(success(await client.torrents({ id }).get())).toMatchObject({
        progress: 1,
        status: "paused",
        verificationError: null,
      });
    },
  ],
  [
    "removing",
    async ({ client }: Server, id: string) => {
      success(await client.torrents({ id }).delete({ deleteFiles: false }));
      expect(success(await client.state.get()).torrents).toEqual([]);
    },
  ],
  [
    "changing the network",
    async ({ client }: Server) => {
      const { network } = success(await client.settings.get());
      if (!network) {
        throw new Error("The network settings are missing");
      }
      success(
        await client.settings.patch({
          network: { ...network, dht: false, lsd: false, natPmp: false, natUpnp: false },
        }),
      );
    },
  ],
])(
  "%s ends a running verification at once",
  async (_name, act) => {
    await using source = await peer();
    await using app = await application({ entry });
    const server = await app.start();
    const { torrent } = await holdChecks(app, server, source);
    const verification = torrent.verify.post();
    await reaches(server, source, "checking");
    await act(server, source.id);
    const ended = await verification;
    expect(ended.status).toBe(409);
    expect(ended.error?.value).toMatchObject({ detail: stopped });
  },
  60_000,
);

test("quitting ends a running verification at once and keeps no failure", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  const server = await app.start();
  await holdChecks(app, server, source);
  success(await server.client.bulk.post({ action: "verify", ids: [source.id] }));
  await reaches(server, source, "checking");
  await server.stop();
  const restarted = await app.start();
  expect(await reaches(restarted, source, "seeding")).toMatchObject({
    progress: 1,
    verificationError: null,
  });
}, 60_000);

test.each([false, true])(
  "a drive that returns under another identity needs no check of its unchanged files (paused: %s)",
  async (paused) => {
    await using source = await peer();
    await using app = await application({ entry });
    const database = join(app.directory, "state", "tofu.sqlite");
    const away = join(app.directory, "away");
    const status = paused ? "paused" : "seeding";
    const server = await app.start();
    const { torrent } = await holdChecks(app, server, source);
    if (paused) {
      success(await torrent.pause.post());
    }
    await server.stop();

    await rename(app.downloadPath, away);
    const unplugged = await app.start();
    expect(
      success(await unplugged.client.torrents({ id: source.id }).get()).storageIssue?.kind,
    ).toBe("storage-unavailable");
    await unplugged.stop();

    await rename(away, app.downloadPath);
    changeStorageDevice(database, source.id);
    const returned = await app.start();
    const { dev } = await stat(app.downloadPath);
    expect(storageDevice(database, source.id)).toEqual({ dev });
    expect(await reaches(returned, source, status)).toMatchObject({
      error: null,
      progress: 1,
      storageIssue: null,
    });
    if (paused) {
      success(await returned.client.torrents({ id: source.id }).resume.post());
      await reaches(returned, source, "seeding");
    }
    await returned.stop();

    await utimes(join(app.downloadPath, source.filename), new Date(0), new Date(0));
    changeStorageDevice(database, source.id);
    const modified = await app.start();
    expect(
      success(await modified.client.torrents({ id: source.id }).get()).storageIssue?.kind,
    ).toBe("modified-files");
  },
  60_000,
);

test("a drive that returns under another identity keeps the earlier failures of its torrents", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  const database = join(app.directory, "state", "tofu.sqlite");
  const server = await app.start();
  const { moving, torrent } = await holdChecks(app, server, source);
  await rm(moving);
  success(await server.client.bulk.post({ action: "verify", ids: [source.id] }));
  const { verificationError } = await waitFor(
    async () => success(await torrent.get()),
    (current) => current.verificationError !== null,
  );
  await server.stop();

  const error = "The engine stopped this torrent";
  recordError(database, source.id, error);
  changeStorageDevice(database, source.id);
  const returned = await app.start();
  expect(success(await returned.client.torrents({ id: source.id }).get())).toMatchObject({
    error,
    status: "error",
    verificationError,
  });
  success(await returned.client.torrents({ id: source.id }).resume.post());
  expect(await reaches(returned, source, "seeding")).toMatchObject({ verificationError });
}, 60_000);
