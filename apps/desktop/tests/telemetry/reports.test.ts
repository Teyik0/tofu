import { expect, test } from "bun:test";

import { version } from "../../package.json";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { waitFor } from "../helpers/poll";

test("usage reports need consent, go out once per day and carry only error identifiers", async () => {
  const received: Record<string, unknown>[] = [];
  let status = 500;
  await using collector = Bun.serve({
    async fetch(request) {
      if (new URL(request.url).pathname !== "/posthog/i/v0/e/") {
        return new Response(null, { status: 404 });
      }
      received.push(await request.json());
      return new Response("{}", { status });
    },
    hostname: "127.0.0.1",
    port: 0,
  });
  await using app = await application({
    entry: "tests/helpers/servers/telemetry-server.ts",
    provider: collector.url.origin,
  });
  const countedErrors = { "storage.access.ENOSPC": 1, "torrent.announce.TrackerRefused": 1 };
  const onMessage = () => undefined;

  const undecided = await app.start({ onMessage });
  expect(success(await undecided.client.telemetry.get()).consent).toBeNull();
  await Bun.sleep(300);
  expect(received).toHaveLength(0);

  success(await undecided.client.telemetry.put({ enabled: true }));
  undecided.child.send("fail");
  await waitFor(
    async () => success(await undecided.client.telemetry.get()).nextReport.errors,
    (errors) => Object.keys(errors).length === 2,
  );
  await undecided.stop();

  const rejected = await app.start();
  await waitFor(
    () => received.length,
    (count) => count === 1,
  );
  expect(success(await rejected.client.telemetry.get()).nextReport.errors).toEqual(countedErrors);
  await rejected.stop();

  status = 200;
  const accepted = await app.start();
  await waitFor(
    async () => success(await accepted.client.telemetry.get()).nextReport.errors,
    (errors) => Object.keys(errors).length === 0,
  );
  expect(received).toHaveLength(2);
  expect(received[1]).toEqual({
    api_key: expect.any(String),
    distinct_id: expect.any(String),
    event: "daily_report",
    properties: {
      $geoip_disable: true,
      $process_person_profile: false,
      arch: process.arch,
      desktop: false,
      errors: countedErrors,
      platform: process.platform,
      version,
    },
  });
  await accepted.stop();

  const sameDay = await app.start();
  await Bun.sleep(300);
  expect(received).toHaveLength(2);
  expect(success(await sameDay.client.telemetry.put({ enabled: false })).consent).toBe(false);
  expect(success(await sameDay.client.telemetry.get())).toMatchObject({
    consent: false,
    nextReport: { errors: {} },
  });
}, 60_000);
