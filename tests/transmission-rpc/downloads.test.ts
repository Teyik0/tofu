import { expect, test } from "bun:test";
import { link, mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";

import type { RpcTorrentSource } from "../../src/api/modules/transmission-rpc/helpers/torrent";
import { rpcTorrent } from "../../src/api/modules/transmission-rpc/helpers/torrent";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { downloadFrom, peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { connect, downloader, importable } from "../helpers/transmission-rpc";

function base64(bytes: Uint8Array) {
  return Buffer.from(bytes).toString("base64");
}

test("a release is downloaded, imported, seeded to its limit and removed with its data", async () => {
  await using source = await peer(undefined, "Series - 01.mkv");
  await using second = await peer(undefined, "Series - 02.mkv");
  await using app = await application();
  const { client, url } = await app.start();
  const { authorization } = await connect(client, "sonarr");
  const rpc = downloader(url, authorization);
  const folder = join(app.downloadPath, "tv-sonarr");
  const release = {
    "download-dir": folder,
    labels: ["tv-sonarr"],
    metainfo: base64(source.torrentFile),
    paused: false,
  };
  expect(await rpc.call("torrent-add", release)).toMatchObject({
    arguments: { "torrent-added": { hashString: source.id } },
    result: "success",
  });
  expect(await rpc.call("torrent-add", release)).toMatchObject({
    arguments: { "torrent-duplicate": { hashString: source.id } },
    result: "success",
  });
  const ids = [source.id.toUpperCase()];
  expect((await rpc.call("queue-move-top", { ids })).result).toBe("success");
  const [waiting] = await rpc.torrents();
  expect(waiting).toMatchObject({ downloadDir: folder, labels: ["tv-sonarr"] });
  expect(importable(waiting)).toBe(false);

  const address = new URL(source.magnet).searchParams.get("x.pe") ?? "";
  success(await client.torrents({ id: source.id }).peers.post({ peer: address }));
  const [complete] = await waitFor(
    () => rpc.torrents(ids),
    ([torrent]) => importable(torrent),
  );
  expect(complete).toMatchObject({ name: source.filename, seedIdleMode: 2, seedRatioMode: 2 });
  const path = join(folder, source.filename);
  expect(new Uint8Array(await Bun.file(path).bytes())).toEqual(new Uint8Array(source.bytes));

  await rpc.call("torrent-set", { ids, labels: ["tv-imported"] });
  expect(
    await rpc.call("torrent-set", { ids, seedIdleLimit: 0, seedIdleMode: 1, seedRatioLimit: 5 }),
  ).toMatchObject({ result: "success" });
  const [finished] = await waitFor(
    () => rpc.torrents(ids),
    ([torrent]) => torrent?.isFinished === true,
  );
  expect(finished).toMatchObject({
    labels: ["tv-imported"],
    leftUntilDone: 0,
    seedIdleLimit: 0,
    seedIdleMode: 1,
    seedRatioLimit: 5,
    seedRatioMode: 1,
    status: 0,
  });
  expect(finished?.secondsSeeding).toBeGreaterThan(0);

  expect(
    (
      await rpc.call("torrent-add", {
        "download-dir": folder,
        filename: second.magnet,
        labels: ["tv-sonarr"],
        paused: true,
      })
    ).result,
  ).toBe("success");
  const { destinations } = success(await client.state.get());
  expect(destinations.filter(({ name }) => name === "tv-sonarr")).toHaveLength(1);

  expect((await rpc.call("torrent-remove", { "delete-local-data": true, ids })).result).toBe(
    "success",
  );
  expect(await Bun.file(path).exists()).toBe(false);
  expect((await rpc.torrents()).map(({ hashString }) => hashString)).toEqual([second.id]);
});

test("a downloader neither sees nor changes the torrents it did not add", async () => {
  await using source = await peer();
  await using app = await application();
  const { client, url } = await app.start();
  const { authorization } = await connect(client, "sonarr");
  const rpc = downloader(url, authorization);
  success(await client.torrents.post({ paused: true, source: source.magnet }));
  const ids = [source.id];
  expect(await rpc.torrents()).toEqual([]);
  for (const [method, input] of [
    ["torrent-add", { filename: source.magnet }],
    ["torrent-set", { ids, labels: ["tv-sonarr"] }],
    ["torrent-remove", { "delete-local-data": true, ids }],
    ["queue-move-top", { ids }],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: Each refused change precedes the next one.
    expect((await rpc.call(method, input)).result).not.toBe("success");
  }
  expect(success(await client.torrents({ id: source.id }).get()).tags).toEqual([]);

  success(await client.torrents({ id: source.id }).delete({ deleteFiles: false }));
  expect((await rpc.call("torrent-add", { filename: source.magnet, paused: true })).result).toBe(
    "success",
  );
  expect(await rpc.torrents()).toHaveLength(1);
  success(await client.torrents({ id: source.id }).delete({ deleteFiles: false }));
  success(await client.torrents.post({ paused: true, source: source.magnet }));
  expect(await rpc.torrents()).toEqual([]);
});

test("a downloader is refused unknown methods, addresses, folders and deletions", async () => {
  await using source = await peer();
  await using app = await application();
  const { client, url } = await app.start();
  const { authorization } = await connect(client, "radarr", false);
  const rpc = downloader(url, authorization);
  const outside = join(app.directory, "outside");
  await Promise.all([mkdir(outside), mkdir(app.downloadPath, { recursive: true })]);
  const linked = join(app.downloadPath, "linked");
  await symlink(outside, linked, "junction");
  const magnet = { filename: source.magnet, paused: true };
  for (const [method, input] of [
    ["torrent-stop", { ids: [source.id] }],
    ["torrent-remove", {}],
    ["torrent-add", { filename: "http://127.0.0.1:1/release.torrent" }],
    ["torrent-add", { filename: "/etc/hosts" }],
    ["torrent-add", { metainfo: base64(new Uint8Array([1, 2, 3])) }],
    ["torrent-add", { ...magnet, "download-dir": "downloads" }],
    ["torrent-add", { ...magnet, "download-dir": outside }],
    ["torrent-add", { ...magnet, "download-dir": linked }],
    ["torrent-add", { ...magnet, "download-dir": join(linked, "tv") }],
    ["torrent-add", { ...magnet, "download-dir": join(app.downloadPath, "..", "outside") }],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: Each refusal precedes the next request.
    expect((await rpc.call(method, input)).result, JSON.stringify(input)).not.toBe("success");
  }
  expect(success(await client.state.get()).torrents).toEqual([]);

  success(
    await client.destinations.post({
      downloadPath: join(app.directory, "movies"),
      name: "radarr",
    }),
  );
  const added = await rpc.call("torrent-add", {
    ...magnet,
    "download-dir": join(app.downloadPath, "radarr"),
  });
  expect(added.result).toBe("success");
  expect(await rpc.torrents()).toMatchObject([{ downloadDir: join(app.directory, "movies") }]);
  const ids = [source.id];
  expect((await rpc.call("torrent-remove", { "delete-local-data": true, ids })).result).toContain(
    "not allowed",
  );
  expect(await rpc.torrents()).toHaveLength(1);
  expect((await rpc.call("torrent-remove", { ids })).result).toBe("success");
});

test("a removal with data keeps a file the user replaced and its torrent", async () => {
  await using source = await peer();
  await using app = await application();
  const { client, url } = await app.start();
  const { authorization } = await connect(client, "sonarr");
  const rpc = downloader(url, authorization);
  await rpc.call("torrent-add", { filename: source.magnet });
  const ids = [source.id];
  await waitFor(
    () => rpc.torrents(ids),
    ([torrent]) => importable(torrent),
  );
  success(await client.torrents({ id: source.id }).pause.post());
  const path = join(app.downloadPath, source.filename);
  const replacement = Buffer.alloc(source.bytes.length, 0x43);
  await rm(path);
  await Bun.write(path, replacement);
  const remove = () => rpc.call("torrent-remove", { "delete-local-data": true, ids });
  expect((await remove()).result).toContain("replaced or changed");
  await waitFor(
    () => rpc.torrents(ids),
    ([torrent]) => torrent?.errorString !== "",
  );
  expect((await remove()).result).toContain("replaced or changed");
  expect(new Uint8Array(await Bun.file(path).bytes())).toEqual(new Uint8Array(replacement));
  const [kept] = await rpc.torrents(ids);
  expect(importable(kept)).toBe(false);
});

test.each([true, false])(
  "a finished download is importable after a restart only with its file (paused: %p)",
  async (paused) => {
    await using source = await peer();
    await using app = await application();
    const first = await app.start();
    const { authorization } = await connect(first.client, "sonarr");
    const before = downloader(first.url, authorization);
    await before.call("torrent-add", { filename: source.magnet, labels: ["tv-sonarr"] });
    await waitFor(
      () => before.torrents(),
      ([torrent]) => importable(torrent),
    );
    if (paused) {
      success(await first.client.torrents({ id: source.id }).pause.post());
    }
    await first.stop();

    const path = join(app.downloadPath, source.filename);
    const second = await app.start();
    const after = downloader(second.url, authorization);
    const [ready] = await waitFor(
      () => after.torrents(),
      ([torrent]) => importable(torrent),
    );
    expect(ready).toMatchObject({ labels: ["tv-sonarr"], name: source.filename });
    await second.stop();

    await rm(path);
    const third = await app.start();
    const missing = downloader(third.url, authorization);
    await waitFor(
      () => missing.torrents(),
      ([torrent]) => torrent?.errorString !== "",
    );
  },
);

test("after an import by hard link and a restart, a torrent seeds to its limit and is removed", async () => {
  await using source = await peer();
  await using app = await application();
  const first = await app.start();
  const { authorization } = await connect(first.client, "sonarr");
  const before = downloader(first.url, authorization);
  await before.call("torrent-add", { filename: source.magnet });
  await waitFor(
    () => before.torrents(),
    ([torrent]) => importable(torrent),
  );
  const path = join(app.downloadPath, source.filename);
  const library = join(app.directory, "library.mkv");
  await link(path, library);
  await first.stop();

  const second = await app.start();
  const after = downloader(second.url, authorization);
  await waitFor(
    () => after.torrents(),
    ([torrent]) => importable(torrent) && torrent?.status === 6,
  );
  const { session } = success(await second.client.host.get());
  const seeded = await downloadFrom(`127.0.0.1:${session.port}`, source.torrentFile);
  expect(new Uint8Array(seeded)).toEqual(new Uint8Array(source.bytes));
  await after.call("torrent-set", { ids: [source.id], seedIdleLimit: 0, seedIdleMode: 1 });
  await waitFor(
    () => after.torrents(),
    ([torrent]) => torrent?.isFinished === true && torrent.status === 0,
  );
  const removed = await after.call("torrent-remove", {
    "delete-local-data": true,
    ids: [source.id],
  });
  expect(removed.result).toBe("success");
  expect(await after.torrents()).toEqual([]);
  expect(await Bun.file(path).exists()).toBe(false);
  expect(new Uint8Array(await Bun.file(library).bytes())).toEqual(new Uint8Array(source.bytes));
});

test("only a complete torrent at rest in its final folder is importable", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  const torrent = client.torrents({ id: source.id });
  const detail = await waitFor(
    async () => success(await torrent.get()),
    ({ status }) => status === "seeding",
  );
  const host = success(await torrent.host.get());
  const defaults = { inactiveMinutes: -1, minutes: -1, ratio: -1 };
  const done: RpcTorrentSource = {
    ...detail,
    files: detail.files.map((file) => ({ ...file, path: file.name })),
    payloadUploaded: 0,
    savePath: host.savePath,
    storageIssue: null,
  };
  const row = (change: Partial<RpcTorrentSource>, limits = defaults) => {
    const mapped = rpcTorrent({ ...done, ...change }, limits);
    return { importable: importable(mapped), mapped, status: mapped.status };
  };
  for (const [status, expected] of [
    ["seeding", 6],
    ["paused", 0],
    ["queued", 5],
  ] as const) {
    expect(row({ status })).toMatchObject({ importable: true, status: expected });
  }
  const files = done.files.map((file) => ({ ...file, downloaded: 0, progress: 0 }));
  const unfinished = { completedAt: null, downloaded: 0, files };
  const issue = { detectedAt: 0, message: "", paths: [] };
  const waiting: [Partial<RpcTorrentSource>, number][] = [
    [{ status: "moving" }, 2],
    [{ status: "checking" }, 2],
    [{ awaitingVerification: true, status: "paused" }, 1],
    [{ status: "metadata" }, 1],
    [{ finalPath: "/final", status: "seeding" }, 2],
    [{ finalPath: "/final", status: "paused" }, 2],
    [{ ...unfinished, status: "paused" }, 0],
    [{ ...unfinished, status: "queued" }, 3],
    [{ ...unfinished, status: "downloading" }, 4],
    [{ ...unfinished, status: "idle" }, 4],
    [{ files, status: "paused" }, 0],
    [{ ...unfinished, files: [], length: 0, status: "metadata" }, 4],
  ];
  for (const [change, status] of waiting) {
    expect(row(change), JSON.stringify(change)).toMatchObject({ importable: false, status });
  }
  for (const change of [
    { finalPath: "/final", moveError: "Not enough space" },
    { error: "Unable to verify", status: "paused" },
    { verificationError: "Verification stopped" },
    { storageIssue: { ...issue, kind: "unfinished-operation" } },
    { storageIssue: { ...issue, kind: "storage-unavailable" } },
  ] as const) {
    const { importable: imported, mapped } = row(change);
    expect(imported).toBe(false);
    expect(mapped.errorString).not.toBe("");
  }

  const own = { inactiveMinutes: null, minutes: null, ratio: 2 };
  const inactive = { ...defaults, inactiveMinutes: 30 };
  const stopped = { seedLimitReached: "inactive", seedSeconds: 1800, status: "paused" } as const;
  expect(row(stopped, inactive).mapped).toMatchObject({
    isFinished: true,
    seedIdleLimit: 0,
    seedIdleMode: 1,
    secondsSeeding: 1800,
  });
  expect(row({ ...stopped, seeding: own }, inactive).mapped).toMatchObject({
    isFinished: false,
    seedIdleMode: 2,
    seedRatioLimit: 2,
    seedRatioMode: 1,
  });
  const timed = { ...defaults, minutes: 30 };
  expect(row({ ...stopped, seedLimitReached: "time" }, timed).mapped.secondsSeeding).toBe(1801);
  expect(row({ seedSeconds: 9000, status: "seeding" }, timed).mapped.secondsSeeding).toBe(1800);
  expect(row({ seedLimitReached: null, status: "paused" }).mapped).toMatchObject({
    isFinished: false,
    seedIdleMode: 2,
    seedRatioMode: 2,
  });
});
