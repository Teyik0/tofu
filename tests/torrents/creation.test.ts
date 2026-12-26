import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, stat, symlink } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";
import parseTorrent from "parse-torrent";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { expectBytes, sessionCookie, success } from "../helpers/assert";
import { torrentHttpSource } from "../helpers/network-proxy";
import { waitFor } from "../helpers/poll";

test("metadata-only creation never announces or alters its source files", async () => {
  await using app = await application();
  const { client } = await app.start();
  using tracker = torrentHttpSource(new Uint8Array());
  const path = join(app.directory, "Metadata only.bin");
  const bytes = randomBytes(65_536);
  await Bun.write(path, bytes);
  const before = await stat(path);
  const announce = `http://127.0.0.1:${tracker.port}/announce`;
  const created = success(
    await client["torrent-creation"].post({
      comment: "Metadata without sharing",
      path,
      pieceSize: "16384",
      private: false,
      startSeeding: false,
      trackers: [announce],
    }),
  );
  expect(created.torrent).toBeInstanceOf(File);
  expect(created.torrent.name).toBe("Metadata only.bin.torrent");
  expect(created.torrent.type).toBe("application/x-bittorrent");
  const parsed = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
  expect(parsed.announce).toEqual([announce]);
  expect(parsed.pieceLength).toBe(16_384);
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  await Bun.sleep(200);
  expect(tracker.requests).toEqual([]);
  const after = await stat(path);
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(new Uint8Array(await readFile(path))).toEqual(new Uint8Array(bytes));
});

test("failed verification removes the creation placeholder and preserves changed source files", async () => {
  await using app = await application({
    entry: "tests/helpers/servers/changed-creation-server.ts",
  });
  const { client } = await app.start();
  const path = join(app.downloadPath, "Unstable.txt");
  await Bun.write(path, randomBytes(65_536));
  const failed = await client["torrent-creation"].post({
    comment: "",
    path,
    pieceSize: "16384",
    private: false,
    startSeeding: true,
    trackers: [],
  });
  expect(failed.status).toBe(409);
  expect(success(await client.state.get()).torrents).toEqual([]);
  expect(Array.from(await Bun.file(path).bytes())).toEqual(Array.from(Buffer.alloc(65_536, 0x42)));
});

test("created torrents seed the original files to a real peer without moving them", async () => {
  await using seed = await application();
  const owner = await seed.start();
  const path = join(seed.downloadPath, "Shared document.txt");
  const bytes = randomBytes(128 * 1024);
  await Bun.write(path, bytes);
  const created = success(
    await owner.client["torrent-creation"].post({
      comment: "A locally created torrent",
      path,
      pieceSize: "16384",
      private: false,
      startSeeding: true,
      trackers: [],
    }),
  );
  expect(created.torrent.name).toBe("Shared document.txt.torrent");
  const metadata = new Uint8Array(await created.torrent.arrayBuffer());
  const parsed = await parseTorrent(metadata);
  expect(parsed.comment).toBe("A locally created torrent");
  expect(parsed.pieceLength).toBe(16_384);
  const saved = join(seed.directory, created.torrent.name);
  await Bun.write(saved, metadata);
  expect((await parseTorrent(new Uint8Array(await Bun.file(saved).arrayBuffer()))).infoHash).toBe(
    parsed.infoHash,
  );
  await waitFor(
    async () => success(await owner.client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  await using download = await application();
  const { client } = await download.start();
  success(
    await client.torrents.file.post({
      file: created.torrent,
      paused: "false",
    }),
  );
  const {
    session: { port },
  } = success(await owner.client.host.get());
  success(await client.torrents({ id: parsed.infoHash }).peers.post({ peer: `127.0.0.1:${port}` }));
  await waitFor(
    async () => success(await client.torrents({ id: parsed.infoHash }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expectBytes(
    await client.torrents({ id: parsed.infoHash }).files({ index: "0" }).content.get(),
    bytes,
  );
  expect(new Uint8Array(await readFile(path))).toEqual(new Uint8Array(bytes));
  const overlapping = await owner.client["torrent-creation"].post({
    comment: "A second torrent for the same original file",
    path,
    pieceSize: "65536",
    private: false,
    startSeeding: true,
    trackers: [],
  });
  expect(overlapping.status).toBe(409);
  expect(success(await owner.client.state.get()).torrents).toHaveLength(1);
  expect(new Uint8Array(await readFile(path))).toEqual(new Uint8Array(bytes));
});

test("private creation requires a tracker and unsafe folders leave the library unchanged", async () => {
  await using app = await application();
  const { client } = await app.start();
  const folder = join(app.directory, "share");
  await mkdir(folder);
  await Bun.write(join(folder, "content.txt"), "example");
  const input = {
    comment: "",
    path: folder,
    pieceSize: "auto" as const,
    private: true,
    startSeeding: false,
    trackers: [],
  };
  expect((await client["torrent-creation"].post(input)).status).toBe(400);
  const created = success(
    await client["torrent-creation"].post({
      ...input,
      trackers: ["https://tracker.example/announce"],
    }),
  );
  const parsed = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
  expect(parsed.private).toBe(true);
  expect(parsed.announce).toEqual(["https://tracker.example/announce"]);
  await symlink(folder, join(folder, "cycle"), "dir");
  expect((await client["torrent-creation"].post({ ...input, private: false })).status).toBe(400);
  expect(
    (await client["torrent-creation"].post({ ...input, path: "relative", private: false })).status,
  ).toBe(400);
  expect(success(await client.state.get()).torrents).toHaveLength(0);
});

test("folders seed their complete nested contents and normal imports still reject existing files", async () => {
  await using app = await application();
  const { client } = await app.start();
  const folder = join(app.downloadPath, "Shared folder");
  await mkdir(join(folder, "nested"), { recursive: true });
  const first = randomBytes(80 * 1024);
  const second = randomBytes(32 * 1024);
  await Bun.write(join(folder, "first.bin"), first);
  await Bun.write(join(folder, "nested", "second.bin"), second);
  const input = {
    comment: "A complete folder",
    path: folder,
    pieceSize: "auto" as const,
    private: false,
    startSeeding: false,
    trackers: [],
  };
  const metadataOnly = success(await client["torrent-creation"].post(input));
  const ordinaryImport = { file: metadataOnly.torrent, paused: "true" as const };
  expect((await client.torrents.file.post(ordinaryImport)).status).toBe(409);
  const claimedImport = { ...ordinaryImport, claimExisting: true };
  expect((await client.torrents.file.post(claimedImport)).status).toBe(422);
  expect(success(await client.state.get()).torrents).toHaveLength(0);
  const created = success(await client["torrent-creation"].post({ ...input, startSeeding: true }));
  const parsed = await parseTorrent(new Uint8Array(await created.torrent.arrayBuffer()));
  const torrent = await waitFor(
    async () => success(await client.torrents({ id: parsed.infoHash }).get()),
    (detail) => detail.status === "seeding",
  );
  expect(torrent.files).toHaveLength(2);
  expect(torrent.files.every((file) => file.progress === 1)).toBe(true);
  expect(torrent.downloaded).toBe(first.byteLength + second.byteLength);
  expect(new Uint8Array(await readFile(join(folder, "first.bin")))).toEqual(new Uint8Array(first));
  expect(new Uint8Array(await readFile(join(folder, "nested", "second.bin")))).toEqual(
    new Uint8Array(second),
  );
});

test("torrent creation is restricted to the owner even for authenticated administrators", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const path = join(app.directory, "owner-only.txt");
  await Bun.write(path, "Owner data");
  const input = {
    comment: "",
    path,
    pieceSize: "auto" as const,
    private: false,
    startSeeding: false,
    trackers: [],
  };
  expect(success(await client["torrent-creation"].post(input)).torrent.name).toBe(
    "owner-only.txt.torrent",
  );
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Administrator",
      role: "administration",
    }),
  );
  const sharing = await client.connections.put({
    enabled: true,
    proxyOrigin: "https://tofu.example.test",
    transport: "proxy",
  });
  success(sharing);
  const owner = treaty<Api>(url, {
    headers: { cookie: sessionCookie(sharing.response), origin: url },
  }).api;
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Administrator",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  success(paired);
  const administrator = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  success(await administrator.settings.get());
  expect((await administrator["torrent-creation"].post(input)).status).toBe(403);
  expect(
    (
      await administrator
        .torrents({ id: "a".repeat(40) })
        .rename.post({ name: "renamed.txt", path: "source.txt" })
    ).status,
  ).toBe(403);
  expect((await client["torrent-creation"].post(input)).status).toBe(401);
  expect((await owner["torrent-creation"].post(input)).status).toBe(403);
  expect(
    (
      await owner
        .torrents({ id: "a".repeat(40) })
        .rename.post({ name: "renamed.txt", path: "source.txt" })
    ).status,
  ).toBe(403);
  expect(success(await owner.state.get()).torrents).toHaveLength(0);
});
