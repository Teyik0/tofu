import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";

const size = 262_144 + 5000;
const names = ["Episode 1.mkv", "Episode 2.mkv", "Episode 3.mkv"] as const;
const episodes = Object.fromEntries(
  names.map((name, index) => [name, Buffer.alloc(size, index + 5)]),
);
const storageCheck = 12_000;

test.each(["restart", "resume", "verify", "repair"] as const)(
  "a pack that waits for the second of two lost shared pieces keeps running, and is then removed (%s)",
  async (check) => {
    await using seed = await application();
    await using partial = await application();
    await using app = await application();
    const season = await seededSeason(seed, episodes);
    const holder = await partial.start();
    const held = holder.client.torrents({ id: season.id });
    success(await holder.client.torrents.file.post({ file: season.file, paused: "true" }));
    success(await held.files({ index: "1" }).put({ priority: "skip" }));
    success(await held.files({ index: "2" }).put({ priority: "skip" }));
    success(await held.resume.post());
    await season.connect(holder.client);
    await waitFor(
      async () => success(await held.get()),
      ({ files }) => files[0]?.progress === 1,
    );
    let server = await app.start();
    const detail = async () => success(await server.client.torrents({ id: season.id }).get());
    success(await server.client.torrents.file.post({ file: season.file, paused: "false" }));
    await season.connect(server.client);
    await waitFor(detail, ({ progress, status }) => progress === 1 && status === "seeding");
    await Bun.sleep(1000);
    await season.disconnect();
    await server.stop();
    server = await app.start();
    await waitFor(detail, ({ progress, status }) => progress === 1 && status === "seeding");
    const torrent = server.client.torrents({ id: season.id });
    success(await torrent.files({ index: "0" }).put({ priority: "skip" }));
    success(await torrent.files({ index: "2" }).put({ priority: "skip" }));
    await Bun.sleep(storageCheck);
    const path = join(app.downloadPath, "Season", names[1]);
    const lose = async () =>
      await Promise.all(
        [names[0], names[2]].map((name) => rm(join(app.downloadPath, "Season", name))),
      );
    if (check === "restart") {
      await server.stop();
      await lose();
      server = await app.start();
    } else if (check === "resume") {
      success(await torrent.pause.post());
      await lose();
      success(await torrent.resume.post());
    } else if (check === "repair") {
      const damaged = Buffer.from(await Bun.file(path).bytes());
      damaged[0] = 0;
      damaged[size - 1] = 0;
      await Bun.write(path, damaged);
      success(await torrent.verify.post());
      expect((await detail()).storageIssue?.kind).toBe("modified-files");
      success(await torrent.repair.post());
    } else {
      await lose();
      success(await torrent.verify.post());
    }
    const { received } = await waitFor(detail, ({ files }) => (files[1]?.progress ?? 1) < 1);
    const { port } = success(await holder.client.host.get()).session;
    await waitFor(
      async () =>
        await server.client.torrents({ id: season.id }).peers.post({ peer: `127.0.0.1:${port}` }),
      ({ status }) => status !== 409,
    );
    const arrived = await waitFor(detail, (current) => current.received > received);
    expect(arrived.files[1]?.progress).toBeLessThan(1);
    await Bun.sleep(storageCheck);
    expect(await detail()).toMatchObject({ error: null, storageIssue: null });
    await season.connect(server.client);
    await waitFor(detail, ({ files, status }) => files[1]?.progress === 1 && status === "seeding");
    expect(episodes[names[1]]?.equals(await Bun.file(path).bytes())).toBe(true);
    success(await server.client.torrents({ id: season.id }).delete({ deleteFiles: true }));
    expect(await Bun.file(path).exists()).toBe(false);
  },
  120_000,
);
