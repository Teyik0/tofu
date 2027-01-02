import { expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { changeStored } from "../helpers/double-claim";
import { waitFor } from "../helpers/poll";
import { seededSeason } from "../helpers/season";
import { verifiedRecords } from "../helpers/storage";

const size = 262_144 + 5000;
const names = ["Stuck 1.mkv", "Stuck 2.mkv", "Stuck 3.mkv"] as const;
const episodes = Object.fromEntries(
  names.map((name, index) => [name, Buffer.alloc(size, index + 5)]),
);
const storageCheck = 12_000;
const servers = "tests/helpers/servers";

test.each([
  "restart",
  "resume",
  "resume while a record is slow",
  "resume while a read is slow",
  "resume while a record and a read are slow",
  "verify",
  "repair",
] as const)(
  "a pack that waits for the second of two lost shared pieces keeps running, and is then removed (%s)",
  async (check) => {
    await using seed = await application();
    await using partial = await application();
    const slow = check.includes("record");
    const slowRead = check.includes("read");
    await using app = await application({
      entry: join(servers, slow || slowRead ? "held-recording-server.ts" : "held-check-server.ts"),
    });
    const heldStart = join(app.directory, "state", "held-start");
    const heldReads = join(app.directory, "state", "held-reads");
    const startedFlushes = join(app.directory, "state", "started-flushes");
    const releasedFlushes = join(app.directory, "state", "released-flushes");
    const folder = join(app.directory, "NormalDisk");
    await mkdir(folder);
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
    await Bun.write(releasedFlushes, "");
    success(
      await server.client
        .destinations({ id: "default" })
        .put({ downloadPath: folder, name: "Disk" }),
    );
    const detail = async () => success(await server.client.torrents({ id: season.id }).get());
    success(await server.client.torrents.file.post({ file: season.file, paused: "false" }));
    await season.connect(server.client);
    await waitFor(detail, ({ progress, status }) => progress === 1 && status === "seeding");
    await waitFor(
      () => verifiedRecords(app.directory, season.id),
      (records) => records.length === names.length && records.every(Boolean),
      30_000,
    );
    await season.disconnect();
    await server.stop();
    if (slow) {
      changeStored(app.directory, season.id, ({ storageFiles = [] }) => {
        for (const file of storageFiles) {
          file.verified = undefined;
        }
      });
      await rm(releasedFlushes);
      await rm(startedFlushes);
    }
    server = await app.start();
    await waitFor(detail, ({ progress, status }) => progress === 1 && status === "seeding");
    const torrent = server.client.torrents({ id: season.id });
    success(await torrent.files({ index: "0" }).put({ priority: "skip" }));
    success(await torrent.files({ index: "2" }).put({ priority: "skip" }));
    await (slow
      ? waitFor(() => Bun.file(startedFlushes).exists(), Boolean)
      : Bun.sleep(storageCheck));
    const path = join(folder, "Season", names[1]);
    const lose = async () =>
      await Promise.all([names[0], names[2]].map((name) => rm(join(folder, "Season", name))));
    await Bun.write(heldStart, "");
    if (check === "restart") {
      await server.stop();
      await lose();
      server = await app.start();
    } else if (check.startsWith("resume")) {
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
    if (slowRead) {
      await Bun.write(heldReads, "");
    }
    await Bun.write(releasedFlushes, "");
    await Bun.sleep(storageCheck);
    if (slowRead) {
      expect(await Bun.file(join(app.directory, "state", "waiting-reads")).exists()).toBe(true);
    }
    await rm(heldStart);
    const { received } = await waitFor(detail, ({ files }) => (files[1]?.progress ?? 1) < 1);
    await rm(heldReads, { force: true });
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
  180_000,
);
