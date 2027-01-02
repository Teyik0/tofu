import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
} from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { renumberVolume } from "../helpers/journal-recovery";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { markShared, pendingReuseCommit, provisionalReuse } from "../helpers/reuse-recovery";
import { reuseTorrent } from "../helpers/reuse-torrent";
import { torrentFile } from "../helpers/torrent-files";

test("renamed cross seeds share bytes, survive restart, seed a real peer and delete independently", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (value) => value.status === "seeding",
  );
  const target = await reuseTorrent(app.directory, [{ bytes: source.bytes, path: "renamed.mkv" }]);
  const preview = success(
    await server.client.torrents.reuse.preview.post({
      sourceId: source.id,
      torrent: target.torrent,
    }),
  );
  expect(preview.files[0]?.suggested).toBe(source.filename);
  const input = {
    destinationId: "default",
    files: preview.files.map((file) => ({ index: file.index, sourcePath: file.suggested })),
    operationId: crypto.randomUUID(),
    paused: false,
    sourceId: source.id,
    torrent: target.torrent,
  };
  expect(success(await server.client.torrents.reuse.post(input)).id).toBe(target.id);
  expect(success(await server.client.torrents.reuse.post(input)).id).toBe(target.id);
  expect(
    success(await server.client.torrents.reuse({ operationId: input.operationId }).get()).stage,
  ).toBe("done");
  await waitFor(
    async () => success(await server.client.torrents({ id: target.id }).get()),
    (value) => value.status === "seeding",
  );
  expect(success(await server.client.torrents({ id: source.id }).get()).sharedData).toBe(true);
  const host = success(await server.client.torrents({ id: target.id }).host.get());
  const original = join(app.downloadPath, source.filename);
  const linked = join(host.savePath, host.files[0]?.path ?? "missing");
  expect((await stat(linked)).ino).toBe((await stat(original)).ino);
  await server.stop();
  pendingReuseCommit(app.directory, input.operationId);
  server = await app.start();
  await waitFor(
    async () => success(await server.client.torrents({ id: target.id }).get()),
    (value) => value.status === "seeding",
  );
  expect(success(await server.client.torrents({ id: target.id }).get()).sharedData).toBe(true);
  await using receiver = await application();
  const remote = await receiver.start();
  success(
    await remote.client.torrents.file.post({
      file: new File([new Uint8Array(target.metadata)], "target.torrent"),
      paused: "false",
    }),
  );
  const {
    session: { port },
  } = success(await server.client.host.get());
  success(
    await remote.client.torrents({ id: target.id }).peers.post({ peer: `127.0.0.1:${port}` }),
  );
  await waitFor(
    async () => success(await remote.client.torrents({ id: target.id }).get()),
    (value) => value.status === "seeding",
  );
  expectBytes(
    await remote.client.torrents({ id: target.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  success(await server.client.torrents({ id: source.id }).delete({ deleteFiles: true }));
  expect(await Bun.file(original).exists()).toBe(false);
  expect(new Uint8Array(await readFile(linked))).toEqual(new Uint8Array(source.bytes));
  success(await server.client.torrents({ id: target.id }).delete({ deleteFiles: true }));
  expect(await Bun.file(linked).exists()).toBe(false);
}, 60_000);

test("repair separates shared data before writing and leaves the other torrent untouched", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (value) => value.status === "seeding",
  );
  const target = await reuseTorrent(app.directory, [
    { bytes: source.bytes, path: "different.mkv" },
  ]);
  const preview = success(
    await client.torrents.reuse.preview.post({ sourceId: source.id, torrent: target.torrent }),
  );
  success(
    await client.torrents.reuse.post({
      destinationId: "default",
      files: preview.files.map((file) => ({ index: file.index, sourcePath: file.suggested })),
      operationId: crypto.randomUUID(),
      paused: true,
      sourceId: source.id,
      torrent: target.torrent,
    }),
  );
  const before = success(await client.torrents({ id: target.id }).host.get());
  const linked = join(before.savePath, before.files[0]?.path ?? "missing");
  const original = join(app.downloadPath, source.filename);
  success(await client.torrents({ id: source.id }).pause.post());
  await truncate(original, source.bytes.length / 2);
  const sharedBeforeRepair = new Uint8Array(await readFile(linked));
  success(await client.torrents({ id: target.id }).verify.post());
  expect(success(await client.torrents({ id: target.id }).get()).storageIssue).not.toBeNull();
  success(await client.torrents({ id: source.id }).repair.post());
  const separated = success(await client.torrents({ id: source.id }).host.get());
  const privateFile = join(separated.savePath, separated.files[0]?.path ?? "missing");
  expect((await stat(privateFile)).ino).not.toBe((await stat(linked)).ino);
  expect(success(await client.torrents({ id: source.id }).get()).sharedData).toBe(false);
  expect(await Bun.file(original).exists()).toBe(false);
  success(await client.torrents({ id: source.id }).resume.post());
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (value) => value.status === "seeding",
  );
  expect(new Uint8Array(await readFile(privateFile))).toEqual(new Uint8Array(source.bytes));
  expect(new Uint8Array(await readFile(linked))).toEqual(sharedBeforeRepair);
  expect((await client.torrents({ id: target.id }).delete({ deleteFiles: true })).status).toBe(409);
  success(await client.torrents({ id: target.id }).delete({ deleteFiles: false }));
  expect(new Uint8Array(await readFile(linked))).toEqual(sharedBeforeRepair);
  expect(await Bun.file(privateFile).exists()).toBe(true);
});

test("whole-torrent verification spans renamed files, empty files and ambiguous candidates", async () => {
  await using app = await application();
  const { client } = await app.start();
  const folder = join(app.directory, "existing");
  await mkdir(folder);
  const a = Buffer.alloc(10_000, 0x61);
  const b = Buffer.alloc(10_000, 0x62);
  await Bun.write(join(folder, "first.bin"), a);
  await Bun.write(join(folder, "second.bin"), b);
  await Bun.write(join(folder, "empty.bin"), new Uint8Array());
  const target = await reuseTorrent(app.directory, [
    { bytes: a, path: "a.bin" },
    { bytes: b, path: "b.bin" },
    { bytes: new Uint8Array(), path: "empty.bin" },
  ]);
  const preview = success(
    await client.torrents.reuse.preview.post({ sourceDirectory: folder, torrent: target.torrent }),
  );
  expect(preview.files.find((file) => file.path.endsWith("/a.bin"))?.candidates.length).toBe(2);
  expect(preview.files.find((file) => file.path.endsWith("/a.bin"))?.suggested).toBe("");
  const sourceNames = new Map([
    ["a.bin", "first.bin"],
    ["b.bin", "second.bin"],
    ["empty.bin", "empty.bin"],
  ]);
  const mapping = preview.files.map((file) => ({
    index: file.index,
    sourcePath: sourceNames.get(file.path.split("/").at(-1) ?? "") ?? "",
  }));
  success(
    await client.torrents.reuse.post({
      destinationId: "default",
      files: mapping,
      operationId: crypto.randomUUID(),
      paused: false,
      sourceDirectory: folder,
      torrent: target.torrent,
    }),
  );
  await waitFor(
    async () => success(await client.torrents({ id: target.id }).get()),
    (value) => value.status === "seeding",
  );
  expectBytes(
    await client
      .torrents({ id: target.id })
      .files({ index: String(preview.files.find((file) => file.path.endsWith("/a.bin"))?.index) })
      .content.get(),
    a,
  );
  expectBytes(
    await client
      .torrents({ id: target.id })
      .files({ index: String(preview.files.find((file) => file.path.endsWith("/b.bin"))?.index) })
      .content.get(),
    b,
  );
});

test("same-size wrong content and unsafe selections never activate a download or modify source data", async () => {
  await using app = await application();
  const { client } = await app.start();
  const folder = join(app.directory, "existing");
  await mkdir(folder);
  const bytes = Buffer.alloc(65_536, 0x61);
  await Bun.write(join(folder, "actual.bin"), bytes);
  const target = await reuseTorrent(app.directory, [
    { bytes: Buffer.alloc(bytes.length, 0x62), path: "target.bin" },
  ]);
  const input = {
    destinationId: "default",
    files: [{ index: 0, sourcePath: "actual.bin" }],
    operationId: crypto.randomUUID(),
    paused: false,
    sourceDirectory: folder,
    torrent: target.torrent,
  };
  expect((await client.torrents.reuse.post(input)).status).toBe(409);
  expect(success(await client.torrents.reuse({ operationId: input.operationId }).get()).stage).toBe(
    "failed",
  );
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  expect(new Uint8Array(await readFile(join(folder, "actual.bin")))).toEqual(new Uint8Array(bytes));
  expect(
    (await readdir(app.downloadPath)).filter((path) => path.startsWith(".tofu-seed-")),
  ).toHaveLength(0);
  expect(
    (
      await client.torrents.reuse.post({
        ...input,
        files: [{ index: 0, sourcePath: "../actual.bin" }],
        operationId: crypto.randomUUID(),
      })
    ).status,
  ).toBe(422);
  await rm(join(folder, "actual.bin"));
  await symlink(join(app.directory, "missing"), join(folder, "actual.bin"));
  const preview = success(
    await client.torrents.reuse.preview.post({ sourceDirectory: folder, torrent: target.torrent }),
  );
  expect(preview.files[0]?.candidates).toHaveLength(0);
});

test("a refused shared copy leaves its source torrent as it was", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  const seeding = () =>
    waitFor(
      async () => success(await server.client.torrents({ id: source.id }).get()),
      (value) => value.status === "seeding",
    );
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await seeding();
  const target = await reuseTorrent(app.directory, [
    { bytes: Buffer.alloc(source.bytes.length, 0x62), path: "target.bin" },
  ]);
  const refused = await server.client.torrents.reuse.post({
    destinationId: "default",
    files: [{ index: 0, sourcePath: source.filename }],
    operationId: crypto.randomUUID(),
    paused: false,
    sourceId: source.id,
    torrent: target.torrent,
  });
  expect(refused.status).toBe(409);
  expect((await seeding()).sharedData).toBe(false);
  await server.stop();
  await provisionalReuse(
    app.directory,
    join(app.downloadPath, source.filename),
    "Other release/target.bin",
    target.id,
  );
  markShared(app.directory, source.id);
  renumberVolume(app.directory);
  server = await app.start();
  expect((await seeding()).sharedData).toBe(false);
}, 60_000);

test("a shared copy refused for one source torrent leaves the others as they were", async () => {
  await using source = await peer();
  const incomplete = await torrentFile("Incomplete.bin");
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (value) => value.status === "seeding",
  );
  success(await client.torrents.file.post({ file: incomplete.file, paused: "true" }));
  await Bun.write(join(app.downloadPath, incomplete.name), incomplete.bytes);
  const { id } = success(await client.state.get()).torrents.find(
    ({ name }) => name === incomplete.name,
  ) ?? { id: "" };
  const unfinished = async () => {
    const { error, progress, sharedData, status, storageIssue } = success(
      await client.torrents({ id }).get(),
    );
    return { error, progress, sharedData, status, storageIssue };
  };
  const before = await unfinished();
  expect(before).toEqual({
    error: null,
    progress: 0,
    sharedData: false,
    status: "paused",
    storageIssue: null,
  });
  const target = await reuseTorrent(app.directory, [
    { bytes: source.bytes, path: "a.bin" },
    { bytes: incomplete.bytes, path: "b.bin" },
  ]);
  const { files } = success(
    await client.torrents.reuse.preview.post({
      sourceDirectory: app.downloadPath,
      torrent: target.torrent,
    }),
  );
  const refused = await client.torrents.reuse.post({
    destinationId: "default",
    files: files.map((file) => ({
      index: file.index,
      sourcePath: file.path.endsWith("a.bin") ? source.filename : incomplete.name,
    })),
    operationId: crypto.randomUUID(),
    paused: false,
    sourceDirectory: app.downloadPath,
    torrent: target.torrent,
  });
  expect(refused.error).toMatchObject({
    status: 409,
    value: { detail: expect.stringContaining("incomplete or damaged torrent") },
  });
  const direct = await client.torrents.reuse.preview.post({
    sourceId: id,
    torrent: target.torrent,
  });
  expect(direct.error).toMatchObject({
    status: 409,
    value: { detail: expect.stringContaining("Complete and verify the source torrent") },
  });
  expect(await unfinished()).toEqual(before);
  expect(success(await client.torrents({ id: source.id }).get())).toMatchObject({
    sharedData: false,
    status: "seeding",
  });
}, 60_000);

test.skipIf(process.platform === "win32")(
  "a shared copy into a folder that cannot be written leaves its source torrent as it was",
  async () => {
    await using source = await peer();
    await using app = await application();
    const { client } = await app.start();
    success(await client.torrents.post({ paused: false, source: source.magnet }));
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      (value) => value.status === "seeding",
    );
    const downloadPath = join(app.directory, "locked");
    const locked = success(await client.destinations.post({ downloadPath, name: "Locked" }));
    await chmod(downloadPath, 0o555);
    const target = await reuseTorrent(app.directory, [{ bytes: source.bytes, path: "target.bin" }]);
    const refused = await client.torrents.reuse.post({
      destinationId: locked.id,
      files: [{ index: 0, sourcePath: source.filename }],
      operationId: crypto.randomUUID(),
      paused: false,
      sourceId: source.id,
      torrent: target.torrent,
    });
    expect(refused.status).toBe(409);
    expect(success(await client.torrents({ id: source.id }).get())).toMatchObject({
      sharedData: false,
      status: "seeding",
    });
  },
  60_000,
);

test.skipIf(process.platform !== "linux")(
  "files on another drive are refused before their torrent is stopped",
  async () => {
    await using source = await peer();
    await using app = await application();
    await using cleanup = new AsyncDisposableStack();
    const drive = await mkdtemp("/dev/shm/tofu-");
    cleanup.defer(() => rm(drive, { force: true, recursive: true }));
    const { client } = await app.start();
    success(
      await client.torrents.post({ downloadPath: drive, paused: false, source: source.magnet }),
    );
    await waitFor(
      async () => success(await client.torrents({ id: source.id }).get()),
      (value) => value.status === "seeding",
    );
    const target = await reuseTorrent(app.directory, [{ bytes: source.bytes, path: "target.bin" }]);
    const operationId = crypto.randomUUID();
    const refused = await client.torrents.reuse.post({
      destinationId: "default",
      files: [{ index: 0, sourcePath: source.filename }],
      operationId,
      paused: false,
      sourceId: source.id,
      torrent: target.torrent,
    });
    expect(refused.error).toMatchObject({
      status: 409,
      value: { detail: expect.stringContaining("another drive") },
    });
    expect((await client.torrents.reuse({ operationId }).get()).status).toBe(404);
    expect(success(await client.torrents({ id: source.id }).get())).toMatchObject({
      sharedData: false,
      status: "seeding",
    });
  },
  60_000,
);

test("startup rolls back unpublished shared links without touching the original data", async () => {
  await using app = await application();
  let server = await app.start();
  await server.stop();
  const original = join(app.directory, "original.bin");
  const bytes = Buffer.alloc(65_536, 0x61);
  await Bun.write(original, bytes);
  const interrupted = await provisionalReuse(
    app.directory,
    original,
    "Other release/file.bin",
    "b".repeat(40),
  );
  server = await app.start();
  expect(
    success(await server.client.torrents.reuse({ operationId: interrupted.operationId }).get())
      .stage,
  ).toBe("failed");
  expect(await Bun.file(interrupted.linked).exists()).toBe(false);
  expect(new Uint8Array(await readFile(original))).toEqual(new Uint8Array(bytes));
  expect(success(await server.client.state.get()).torrents).toHaveLength(0);
});

test("moving a cross seed separates its storage while leaving an external source in place", async () => {
  await using app = await application();
  const { client } = await app.start();
  const folder = join(app.directory, "existing");
  await mkdir(folder);
  const bytes = Buffer.alloc(65_536, 0x61);
  const original = join(folder, "actual.bin");
  await Bun.write(original, bytes);
  const target = await reuseTorrent(app.directory, [{ bytes, path: "renamed.bin" }]);
  success(
    await client.torrents.reuse.post({
      destinationId: "default",
      files: [{ index: 0, sourcePath: "actual.bin" }],
      operationId: crypto.randomUUID(),
      paused: true,
      sourceDirectory: folder,
      torrent: target.torrent,
    }),
  );
  success(
    await client
      .destinations({ id: "default" })
      .put({ downloadPath: join(app.directory, "moved"), moveFiles: true, name: "Moved" }),
  );
  const host = success(await client.torrents({ id: target.id }).host.get());
  const moved = join(host.savePath, host.files[0]?.path ?? "missing");
  expect((await stat(moved)).ino).not.toBe((await stat(original)).ino);
  expect(new Uint8Array(await readFile(moved))).toEqual(new Uint8Array(bytes));
  expect(new Uint8Array(await readFile(original))).toEqual(new Uint8Array(bytes));
  expect(success(await client.torrents({ id: target.id }).get()).sharedData).toBe(false);
  success(await client.torrents({ id: target.id }).delete({ deleteFiles: true }));
  expect(await Bun.file(original).exists()).toBe(true);
});

test("verification can be cancelled and rejects concurrent mutations without downloading anything", async () => {
  await using app = await application({
    entry: "tests/helpers/servers/slow-verification-server.ts",
  });
  const { client } = await app.start();
  const folder = join(app.directory, "existing");
  await mkdir(folder);
  const bytes = Buffer.alloc(4 * 1024 * 1024, 0x61);
  await Bun.write(join(folder, "actual.bin"), bytes);
  const target = await reuseTorrent(app.directory, [{ bytes, path: "renamed.bin" }]);
  const operationId = crypto.randomUUID();
  const request = client.torrents.reuse.post({
    destinationId: "default",
    files: [{ index: 0, sourcePath: "actual.bin" }],
    operationId,
    paused: false,
    sourceDirectory: folder,
    torrent: target.torrent,
  });
  await waitFor(
    async () => (await client.torrents.reuse({ operationId }).get()).data,
    (value) => value?.stage === "verifying",
  );
  expect(
    (await client.torrents.post({ paused: true, source: `magnet:?xt=urn:btih:${target.id}` }))
      .status,
  ).toBe(409);
  success(await client.torrents.reuse({ operationId }).cancel.post());
  expect((await request).status).toBe(409);
  expect(success(await client.torrents.reuse({ operationId }).get()).stage).toBe("cancelled");
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  expect(new Uint8Array(await readFile(join(folder, "actual.bin")))).toEqual(new Uint8Array(bytes));
  expect(
    (await readdir(app.downloadPath)).filter((path) => path.startsWith(".tofu-seed-")),
  ).toHaveLength(0);
});
