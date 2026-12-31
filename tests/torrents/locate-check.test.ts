import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { StoredEntry } from "../../src/api/modules/torrents/helpers/entries";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored, storedTorrent } from "../helpers/double-claim";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

type Server = Awaited<ReturnType<Awaited<ReturnType<typeof application>>["start"]>>;
type Client = Server["client"];

const slowEntry = "tests/helpers/servers/slow-checks-server.ts";
const length = 1024 * 1024;

async function outcome<T>(request: Promise<T>) {
  const [settled] = await Promise.allSettled([request]);
  return settled.status === "fulfilled" ? settled.value : null;
}

async function addPartial(client: Client, id: string, source: Awaited<ReturnType<typeof peer>>) {
  success(await client.settings.patch({ downloadLimit: 128 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => (torrent.files[0]?.downloaded ?? 0) >= 64 * 1024 && (torrent.progress ?? 1) < 1,
    15_000,
  );
  success(await client.torrents({ id }).pause.post());
}

test.each(
  (["pause", "SIGKILL"] as const).flatMap((cut) =>
    (["partial", "none"] as const).map((downloaded) => ({ cut, downloaded })),
  ),
)(
  "Locate on another folder cut by $cut with $downloaded data downloaded blocks Resume and keeps its file",
  async ({ cut, downloaded }) => {
    await using source = await peer(length, "WrongFolder.mkv");
    await using app = await application({ entry: slowEntry });
    await mkdir(join(app.directory, "state"), { recursive: true });
    await Bun.write(join(app.directory, "state", "slow-check-ms"), "4000");
    const folder = join(app.directory, "wrong");
    await mkdir(folder);
    const wrongPath = join(folder, source.filename);
    await Bun.write(wrongPath, Buffer.alloc(length, 7));
    const wrongBytes = await Bun.file(wrongPath).bytes();

    let server = await app.start();
    let { client } = server;
    const peerAddress = new URL(source.magnet).searchParams.get("x.pe") ?? "";
    if (downloaded === "partial") {
      await addPartial(client, source.id, source);
    } else {
      success(
        await client.torrents.file.post({
          file: new File([new Uint8Array(source.torrentFile)], "source.torrent"),
          paused: "true",
        }),
      );
      await server.stop();
      changeStored(app.directory, source.id, (entry) => {
        entry.source = source.magnet;
        entry.detail.magnet = source.magnet;
      });
      server = await app.start();
      ({ client } = server);
      await waitFor(
        async () => success(await client.torrents({ id: source.id }).get()),
        (torrent) => torrent.files.length > 0 && torrent.files[0]?.downloaded === 0,
        10_000,
      );
    }
    const locating = outcome(
      client.torrents({ id: source.id }).locate.post({ downloadPath: folder }),
    );
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      (torrent) => torrent.status === "checking",
      5000,
    );
    await waitFor(
      () =>
        Promise.resolve(JSON.parse(storedTorrent(app.directory, source.id).value) as StoredEntry),
      (entry) => entry.detail.savePath === folder,
      3000,
    );
    if (cut === "pause") {
      const pausedAt = Date.now();
      success(await client.torrents({ id: source.id }).pause.post());
      expect(Date.now() - pausedAt).toBeLessThan(2000);
      expect((await locating)?.status).toBe(409);
    } else {
      server.child.kill("SIGKILL");
      await server.child.exited;
      await Promise.allSettled([server.stop()]);
      await locating;
      server = await app.start();
      ({ client } = server);
    }

    const blocked = await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      (torrent) => torrent.storageIssue?.kind === "modified-files",
      10_000,
    );
    expect(blocked.status).not.toBe("seeding");
    success(await client.settings.patch({ downloadLimit: 0 }));
    expect((await client.torrents({ id: source.id }).resume.post()).status).toBe(409);
    await Bun.sleep(3000);
    expect(await Bun.file(wrongPath).bytes()).toEqual(wrongBytes);

    success(
      await client.torrents({ id: source.id }).locate.post({ downloadPath: app.downloadPath }),
    );
    success(await client.torrents({ id: source.id }).resume.post());
    await waitFor(
      async () =>
        (await client.torrents({ id: source.id }).peers.post({ peer: peerAddress })).status,
      (status) => status === 200,
      6000,
    );
    const completed = await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      (torrent) => torrent.status === "seeding",
      20_000,
    );
    expect(completed).toMatchObject({ error: null, progress: 1, storageIssue: null });
    expect(await Bun.file(join(app.downloadPath, source.filename)).bytes()).toEqual(
      new Uint8Array(source.bytes),
    );
  },
  45_000,
);
