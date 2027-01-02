import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { paddedV1, versionedPeer } from "../helpers/hybrid-peer";
import { fixtureEngine } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

const repeated = { "a.bin": 40_000, "b.bin": 40_000, "c.bin": 5 };
const distinct = { "a.bin": 40_000, "b.bin": 70_000, "c.bin": 5 };
const message =
  "Tofu cannot download this torrent yet: several of its padding files have the same name. Choose another version of this torrent.";

async function paddedPeer(directory: string, sizes: Record<string, number>) {
  await using startup = new AsyncDisposableStack();
  const hybrid = startup.use(await versionedPeer("hybrid", sizes));
  const { id, torrentFile } = paddedV1(hybrid.torrentFile);
  const folder = join(directory, "seed", "Shared");
  await mkdir(folder, { recursive: true });
  await Promise.all(
    hybrid.files.map(({ bytes, path }) => Bun.write(join(directory, "seed", path), bytes)),
  );
  const { engine, lease } = await fixtureEngine();
  startup.use(lease);
  const seed = await engine.start_seed({
    listen_address: "127.0.0.1:0",
    source_path: folder,
    torrent: new Uint8Array(torrentFile),
  });
  if (seed.error) {
    throw seed.error;
  }
  startup.defer(async () => {
    await engine.remove(seed.data);
  });
  const snapshot = await waitFor(
    () => engine.snapshot(seed.data),
    ({ data }) => data?.listening === true && data.phase === "seeding",
  );
  const address = `127.0.0.1:${snapshot.data?.bound_address?.split(":").pop()}`;
  const resources = startup.move();
  return {
    file: new File([new Uint8Array(torrentFile)], "padded.torrent"),
    id,
    magnet: `magnet:?xt=urn:btih:${id}&x.pe=${address}`,
    [Symbol.asyncDispose]: resources.disposeAsync.bind(resources),
  };
}

test("a v1 torrent whose padding files share a name is refused with the reason", async () => {
  await using app = await application();
  await using source = await paddedPeer(app.directory, repeated);
  const { client } = await app.start();
  const refused = await client.torrents.file.post({ file: source.file, paused: "false" });
  expect(refused.status).toBe(422);
  expect(refused.error?.value).toMatchObject({ detail: message });
  expect(success(await client.state.get()).torrents).toEqual([]);
});

test("a magnet link says why its torrent cannot start, also after a restart", async () => {
  await using app = await application();
  await using source = await paddedPeer(app.directory, repeated);
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  const failed = async () =>
    await waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      ({ error }) => error !== null,
    );
  expect(await failed()).toMatchObject({ error: message, length: 98_309, progress: 0 });
  expect((await server.client.torrents({ id: source.id }).verify.post()).status).toBe(409);
  await server.stop();
  server = await app.start();
  success(await server.client.torrents({ id: source.id }).resume.post());
  expect(await failed()).toMatchObject({ error: message, length: 98_309, progress: 0 });
  expect(existsSync(join(app.downloadPath, "Shared"))).toBe(false);
});

test("a v1 torrent whose padding files have different names still downloads", async () => {
  await using app = await application();
  await using source = await paddedPeer(app.directory, distinct);
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const torrent = await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    ({ error, status }) => status === "seeding" || error !== null,
  );
  expect(torrent).toMatchObject({ error: null, progress: 1, status: "seeding" });
});
