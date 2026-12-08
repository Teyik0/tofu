import { expect, test } from "bun:test";

import { application } from "../helpers/app";
import { expectBytes, success } from "../helpers/assert";
import { idlePeer } from "../helpers/idle-peer";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

test("protocol-only peers cannot satisfy a seed ratio or reset its inactivity limit", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const {
    session: { port },
  } = success(await client.host.get());
  await using idle = await idlePeer(source.torrentFile, `127.0.0.1:${port}`);
  const before = idle.state.metadataReplyBytes;
  await waitFor(
    () => idle.state.metadataReplyBytes,
    (bytes) => bytes > before,
  );
  expect(idle.state.payloadBytes).toBe(0);
  expect(idle.state.error).toBeNull();
  success(
    await client.torrents({ id: source.id }).options.patch({
      seeding: { inactiveMinutes: -1, minutes: -1, ratio: 0.001 },
    }),
  );
  const active = success(await client.torrents({ id: source.id }).get());
  expect(active.status).toBe("seeding");
  expect(active.ratio).toBe(0);
  success(
    await client.torrents({ id: source.id }).options.patch({
      seeding: { inactiveMinutes: 0.03, minutes: -1, ratio: 0.001 },
    }),
  );
  const stopped = await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "paused",
  );
  expect(stopped.seedLimitReached).toBe("inactive");
  expect(stopped.ratio).toBe(0);
  expect(idle.state.payloadBytes).toBe(0);
  expect(idle.state.error).toBeNull();
});

test("queue order survives restart, forced starts bypass limits, and completed downloads release slots", async () => {
  await using first = await peer(undefined, "First.mkv");
  await using second = await peer(undefined, "Second.mkv");
  await using app = await application();
  let server = await app.start();
  success(
    await server.client.settings.patch({
      queue: { enabled: true, maxActive: 0, maxDownloads: 0, maxSeeds: 0 },
    }),
  );
  success(await server.client.torrents.post({ paused: false, source: first.magnet }));
  success(await server.client.torrents.post({ paused: false, source: second.magnet }));
  expect(success(await server.client.torrents({ id: first.id }).get()).status).toBe("queued");
  expect(success(await server.client.torrents({ id: second.id }).get()).status).toBe("queued");
  success(await server.client.torrents({ id: second.id }).queue.post({ position: "top" }));
  expect(success(await server.client.torrents({ id: second.id }).get()).queuePosition).toBe(0);
  await server.stop();
  server = await app.start();
  expect(success(await server.client.torrents({ id: second.id }).get()).queuePosition).toBe(0);
  expect(success(await server.client.torrents({ id: second.id }).get()).status).toBe("queued");
  success(await server.client.torrents({ id: first.id }).options.patch({ forceStart: true }));
  await waitFor(
    async () => success(await server.client.torrents({ id: first.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expect(success(await server.client.torrents({ id: first.id }).get()).forceStart).toBe(true);
  success(await server.client.torrents({ id: first.id }).options.patch({ forceStart: false }));
  expect(success(await server.client.torrents({ id: first.id }).get()).status).toBe("queued");
  success(await server.client.torrents({ id: first.id }).verify.post());
  expect(success(await server.client.torrents({ id: first.id }).get()).status).toBe("queued");
  success(
    await server.client.settings.patch({
      queue: { enabled: true, maxActive: 1, maxDownloads: 1, maxSeeds: 0 },
    }),
  );
  await waitFor(
    async () => success(await server.client.torrents({ id: second.id }).get()),
    (torrent) => torrent.progress === 1 && torrent.status === "queued",
  );
  expectBytes(
    await server.client.torrents({ id: second.id }).files({ index: "0" }).content.get(),
    second.bytes,
  );
  success(await server.client.torrents({ id: second.id }).pause.post());
  expect(success(await server.client.torrents({ id: second.id }).get()).status).toBe("paused");
});

test("global and per-torrent seeding limits pause without deleting data and persist", async () => {
  await using source = await peer();
  await using app = await application();
  let server = await app.start();
  success(
    await server.client.settings.patch({ seeding: { inactiveMinutes: -1, minutes: -1, ratio: 0 } }),
  );
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  const stopped = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "paused",
  );
  expect(stopped.seedLimitReached).toBe("ratio");
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
  success(
    await server.client
      .torrents({ id: source.id })
      .options.patch({ seeding: { inactiveMinutes: -1, minutes: -1, ratio: -1 } }),
  );
  success(await server.client.torrents({ id: source.id }).resume.post());
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  success(
    await server.client
      .torrents({ id: source.id })
      .options.patch({ seeding: { inactiveMinutes: -1, minutes: 0, ratio: -1 } }),
  );
  const timed = success(await server.client.torrents({ id: source.id }).get());
  expect(timed.status).toBe("paused");
  expect(timed.seedLimitReached).toBe("time");
  success(
    await server.client
      .torrents({ id: source.id })
      .options.patch({ seeding: { inactiveMinutes: 0.02, minutes: -1, ratio: -1 } }),
  );
  success(await server.client.torrents({ id: source.id }).resume.post());
  const inactive = await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "paused",
  );
  expect(inactive.seedLimitReached).toBe("inactive");
  await server.stop();
  server = await app.start();
  const restored = success(await server.client.torrents({ id: source.id }).get());
  expect(restored.status).toBe("paused");
  expect(restored.seedLimitReached).toBe("inactive");
  expect(restored.seeding).toEqual({ inactiveMinutes: 0.02, minutes: -1, ratio: -1 });
  expectBytes(
    await server.client.torrents({ id: source.id }).files({ index: "0" }).content.get(),
    source.bytes,
  );
});

test("alternative bandwidth limits and weekly overnight schedules control real transfers", async () => {
  await using source = await peer();
  await using app = await application();
  const { client } = await app.start();
  const alternate = {
    days: [] as number[],
    downloadLimit: 1024,
    enabled: true,
    end: "00:00",
    scheduleEnabled: false,
    start: "00:00",
    uploadLimit: -1,
  };
  success(await client.settings.patch({ alternateSpeed: alternate }));
  expect(success(await client.host.get()).session.alternateSpeedActive).toBe(true);
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await Bun.sleep(300);
  expect(success(await client.torrents({ id: source.id }).get()).downloaded).toBeLessThan(
    source.bytes.length,
  );
  success(await client.settings.patch({ alternateSpeed: { ...alternate, enabled: false } }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  expect(success(await client.host.get()).session.alternateSpeedActive).toBe(false);
  const local = new Date();
  const early = local.getHours() < 12;
  const day = early ? (local.getDay() + 6) % 7 : local.getDay();
  const schedule = {
    ...alternate,
    days: [day],
    enabled: false,
    end: early ? "12:00" : "11:00",
    scheduleEnabled: true,
    start: early ? "23:00" : "12:00",
  };
  success(await client.settings.patch({ alternateSpeed: schedule }));
  expect(success(await client.host.get()).session.alternateSpeedActive).toBe(true);
  success(await client.settings.patch({ alternateSpeed: { ...schedule, days: [(day + 3) % 7] } }));
  expect(success(await client.host.get()).session.alternateSpeedActive).toBe(false);
  const invalid = await client.settings.patch({ alternateSpeed: { ...schedule, start: "25:00" } });
  expect(invalid.status).toBe(422);
});
