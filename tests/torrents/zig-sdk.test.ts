import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { create_engine } from "@zigtorrent/sdk";

import { zigTorrentStream } from "../../src/api/modules/torrents/zig-stream";
import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

test("Zig SDK transfers from libtorrent, streams flushed bytes and resumes persisted metadata", async () => {
  await using source = await peer(256 * 1024);
  const directory = await mkdtemp(join(tmpdir(), "tofu-zig-"));
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => rm(directory, { force: true, recursive: true }));
  const opened = await create_engine();
  expect(opened.error).toBeNull();
  if (opened.error) {
    throw opened.error;
  }
  const engine = opened.data;
  cleanup.defer(async () => {
    expect((await engine.close()).error).toBeNull();
  });
  const output = join(directory, source.filename);
  const started = await engine.start({
    dynamic_selection: true,
    magnet: source.magnet,
    output_path: output,
    seed_after_download: { listen_address: "127.0.0.1:0" },
  });
  expect(started.error).toBeNull();
  if (started.error) {
    throw started.error;
  }
  const handle = started.data;
  await waitFor(
    async () => {
      const result = await engine.metadata(handle);
      return result.data;
    },
    (metadata) => metadata !== null,
  );
  const bytes = await new Response(
    zigTorrentStream(engine, handle, {
      file_index: 0,
      length_bytes: source.bytes.length,
      offset_bytes: 0n,
    }),
  ).bytes();
  expect(bytes).toEqual(new Uint8Array(source.bytes));
  const seeded = await waitFor(
    async () => {
      const result = await engine.snapshot(handle);
      if (result.error) {
        throw result.error;
      }
      expect(result.data.error).toBeNull();
      return result.data;
    },
    (snapshot) => snapshot.state === "complete" && snapshot.listening,
  );
  expect(await Bun.file(output).bytes()).toEqual(new Uint8Array(source.bytes));
  await using receiver = await application();
  const { client } = await receiver.start();
  success(
    await client.torrents.post({
      paused: false,
      source: `magnet:?xt=urn:btih:${source.id}&x.pe=${seeded.bound_address}`,
    }),
  );
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  const exported = await engine.export_torrent(handle);
  expect(exported.error).toBeNull();
  if (exported.error) {
    throw exported.error;
  }
  expect((await engine.pause(handle)).error).toBeNull();
  expect((await engine.resume(handle)).error).toBeNull();
  expect((await engine.remove(handle)).error).toBeNull();
  const restored = await engine.start({
    magnet: `magnet:?xt=urn:btih:${source.id}`,
    output_path: output,
    resume_existing: true,
    torrent: exported.data,
  });
  expect(restored.error).toBeNull();
  if (restored.error) {
    throw restored.error;
  }
  const completed = await waitFor(
    async () => {
      const result = await engine.snapshot(restored.data);
      if (result.error) {
        throw result.error;
      }
      expect(result.data.error).toBeNull();
      return result.data;
    },
    (snapshot) => snapshot.state === "complete",
  );
  expect(completed.verified_bytes).toBe(BigInt(source.bytes.length));
  expect(completed.written_bytes).toBe(0n);
});
