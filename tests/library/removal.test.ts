import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

test("removal preserves data unless explicitly requested and never deletes unrelated files", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const path = join(app.downloadPath, source.filename);
  const unrelated = join(app.downloadPath, "notes.txt");
  await Bun.write(unrelated, "Keep this file");
  success(await client.torrents({ id: source.id }).delete({ deleteFiles: false }));
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  expect(new Uint8Array(await Bun.file(path).bytes())).toEqual(new Uint8Array(source.bytes));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(await client.torrents({ id: source.id }).delete({ deleteFiles: true }));
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  expect(await Bun.file(path).exists()).toBe(false);
  expect(await Bun.file(unrelated).text()).toBe("Keep this file");
  // The engine's hidden parts file goes with the data.
  expect(await readdir(app.downloadPath)).toEqual(["notes.txt"]);
});

type Application = Awaited<ReturnType<typeof application>>;
type Client = Awaited<ReturnType<Application["start"]>>["client"];
type Peer = Awaited<ReturnType<typeof peer>>;

const seeding = (client: Client, { id }: Peer) =>
  waitFor(
    async () => success(await client.torrents({ id }).get()),
    (torrent) => torrent.status === "seeding",
  );

async function changedWhileClosed(app: Application, source: Peer, changed: Uint8Array) {
  const server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding(server.client, source);
  await server.stop();
  const path = join(app.downloadPath, source.filename);
  await Bun.write(path, changed);
  const { client } = await app.start();
  return { client, path, torrent: client.torrents({ id: source.id }) };
}

const changedSince = {
  status: 409,
  value: { detail: expect.stringContaining("changed since this torrent used it") },
};

test.each([
  { change: (bytes: Uint8Array) => new Uint8Array(randomBytes(bytes.length)), state: "replaced" },
  {
    change: (bytes: Uint8Array) => new Uint8Array(bytes).fill(0, 0, 16_384),
    state: "damaged",
  },
])(
  "a file $state while the app was closed is not deleted, and repairing the download still works",
  async ({ change, state }) => {
    await using source = await peer();
    await using app = await application();
    const changed = change(source.bytes);
    const { client, path, torrent } = await changedWhileClosed(app, source, changed);
    expect((await torrent.delete({ deleteFiles: true })).error).toMatchObject(changedSince);
    expect(await Bun.file(path).bytes()).toEqual(changed);
    success(await torrent.verify.post());
    if (state === "replaced") {
      expect((await torrent.delete({ deleteFiles: true })).error).toMatchObject(changedSince);
      expect(await Bun.file(path).bytes()).toEqual(changed);
    }
    expect(success(await torrent.get()).storageIssue?.kind).toBe("modified-files");
    success(await torrent.repair.post());
    success(await torrent.resume.post());
    await seeding(client, source);
    expect(await Bun.file(path).bytes()).toEqual(new Uint8Array(source.bytes));
    success(await torrent.delete({ deleteFiles: true }));
    expect(await Bun.file(path).exists()).toBe(false);
  },
  60_000,
);

test("a changed file that the user located again is deleted with its torrent", async () => {
  await using source = await peer();
  await using app = await application();
  const changed = new Uint8Array(randomBytes(source.bytes.length));
  const { path, torrent } = await changedWhileClosed(app, source, changed);
  success(await torrent.locate.post({ downloadPath: app.downloadPath }));
  success(await torrent.delete({ deleteFiles: true }));
  expect(await Bun.file(path).exists()).toBe(false);
}, 60_000);

test("a file that the engine is still writing is deleted with its torrent", async () => {
  await using source = await peer(4 * 1024 * 1024);
  await using app = await application();
  const { client } = await app.start();
  success(await client.settings.patch({ downloadLimit: 256 * 1024 }));
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const torrent = client.torrents({ id: source.id });
  const { progress } = await waitFor(
    async () => success(await torrent.get()),
    (detail) => (detail.progress ?? 0) > 0.3,
    30_000,
  );
  expect(progress).toBeLessThan(1);
  success(await torrent.delete({ deleteFiles: true }));
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(false);
}, 60_000);
