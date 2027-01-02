import { expect, test } from "bun:test";

import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { openDatabase } from "../helpers/database";
import { pairPhone } from "../helpers/paired-phone";
import { basic, connect, downloader, openedStatus } from "../helpers/transmission-rpc";

const DAY = 86_400_000;

function statuses(endpoint: string, attempts: Record<string, string>[]) {
  return Promise.all(attempts.map(async (headers) => (await fetch(endpoint, { headers })).status));
}

test("the Transmission endpoint admits only its own credentials", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const endpoint = `${url}/transmission/rpc`;
  const closed = await fetch(endpoint);
  expect(closed.status).toBe(401);
  expect(closed.headers.has("www-authenticate")).toBe(false);
  expect((await fetch(`${endpoint}/`)).status).toBe(401);

  const { authorization } = await connect(client, "sonarr");
  const opened = await fetch(endpoint, { headers: { authorization } });
  expect(opened.status).toBe(409);
  expect(opened.headers.get("x-transmission-session-id")).toBeTruthy();
  const stale = await fetch(endpoint, {
    body: JSON.stringify({ method: "session-get" }),
    headers: { authorization, "content-type": "application/json" },
    method: "POST",
  });
  expect(stale.status).toBe(409);
  const { arguments: session, result } = await downloader(url, authorization).call("session-get");
  expect(result).toBe("success");
  expect(session).toMatchObject({
    "download-dir": app.downloadPath,
    "idle-seeding-limit-enabled": false,
    "rpc-version": 17,
    version: "4.0.6 (Tofu)",
  });

  const assistant = success(
    await client.access.assistants.post({
      canDeleteFiles: true,
      label: "Assistant",
      role: "administration",
    }),
  );
  const password = Buffer.from(authorization.slice(6), "base64").toString().slice("sonarr:".length);
  const strangers: Record<string, string>[] = [
    { authorization: basic("radarr", password) },
    { authorization: basic("sonarr", "wrong") },
    { authorization: basic("sonarr", assistant.token) },
    { authorization: `Bearer ${assistant.token}` },
    { authorization: `Bearer ${password}` },
  ];
  expect(await statuses(endpoint, strangers)).toEqual(strangers.map(() => 401));
  const misplaced: Record<string, string>[] = [
    { authorization, origin: url },
    { authorization, "sec-fetch-site": "same-origin" },
    { authorization, "x-forwarded-for": "203.0.113.7" },
    { authorization, host: "tofu.example.test" },
  ];
  expect(await statuses(endpoint, misplaced)).toEqual(misplaced.map(() => 403));
});

test("a desktop app without remote access answers its downloader on this computer only", async () => {
  await using app = await application();
  const first = await app.start();
  const { authorization } = await connect(first.client, "radarr");
  await first.stop();
  const desktop = await app.start({ desktop: true });
  expect((await downloader(desktop.url, authorization).call("session-get")).result).toBe("success");
  expect((await fetch(`${desktop.url}/api/state`, { headers: { authorization } })).status).toBe(
    403,
  );
  expect((await fetch(`${desktop.url}/mcp`, { headers: { authorization } })).status).toBe(403);
});

test("a shared server admits a downloader through its enabled address until it is revoked", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const { authorization, id } = await connect(client, "sonarr");
  const sharing = await client.connections.put({
    enabled: true,
    proxyOrigin: "https://tofu.example.test",
    transport: "proxy",
  });
  success(sharing);
  const cookie = sessionCookie(sharing.response);
  const shared = { "x-forwarded-for": "203.0.113.7", "x-forwarded-host": "tofu.example.test" };
  const remote = downloader(url, authorization, shared);
  expect((await remote.call("session-get")).result).toBe("success");
  expect(
    (
      await downloader(url, authorization, {
        ...shared,
        "x-forwarded-host": "other.example.test",
      }).open()
    ).status,
  ).toBe(403);
  const browser = { cookie, origin: url };
  expect((await fetch(`${url}/transmission/rpc`, { headers: { ...shared, cookie } })).status).toBe(
    401,
  );
  expect((await fetch(`${url}/transmission/rpc/`, { headers: browser })).status).toBe(401);
  expect((await fetch(`${url}/api/state`, { headers: { authorization } })).status).toBe(401);

  const revoked = await fetch(`${url}/api/access/devices/${id}`, {
    headers: browser,
    method: "DELETE",
  });
  expect(revoked.status).toBe(200);
  expect((await remote.open()).status).toBe(401);
});

test("repeated wrong passwords are refused for a minute, for that client only", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const { authorization } = await connect(client, "sonarr");
  success(
    await client.connections.put({
      enabled: true,
      proxyOrigin: "https://tofu.example.test",
      transport: "proxy",
    }),
  );
  const from = (address: string) => ({
    "x-forwarded-for": address,
    "x-forwarded-host": "tofu.example.test",
  });
  const guess = downloader(url, basic("sonarr", "wrong"), from("203.0.113.7"));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Each failure must be recorded before the next.
    expect(await openedStatus(guess)).toBe(401);
  }
  expect(await openedStatus(guess)).toBe(429);
  expect(await openedStatus(downloader(url, authorization, from("203.0.113.7")))).toBe(409);
  const other = downloader(url, basic("sonarr", "wrong"), from("203.0.113.8"));
  expect(await openedStatus(other)).toBe(401);
});

test("a connection stays valid after months without a request", async () => {
  await using app = await application();
  const first = await app.start();
  const { authorization, id } = await connect(first.client, "sonarr");
  await first.stop();
  using database = openDatabase(app.directory);
  const idleExpiresAt = () =>
    database
      .query<{ idleExpiresAt: number }, [string]>(
        "SELECT idleExpiresAt FROM device_sessions WHERE deviceId = ?",
      )
      .get(id)?.idleExpiresAt ?? 0;
  const years = Date.now() + 3650 * DAY;
  expect(idleExpiresAt()).toBeGreaterThan(years);
  database.run("UPDATE device_sessions SET lastSeenAt = ? WHERE deviceId = ?", [
    Date.now() - 90 * DAY,
    id,
  ]);
  const second = await app.start();
  expect(await openedStatus(downloader(second.url, authorization))).toBe(409);
  expect(idleExpiresAt()).toBeGreaterThan(years);
});

test("a connection holds only its creator's permissions and loses the ones removed from it", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const { authorization, id } = await connect(client, "sonarr");
  const rpc = downloader(url, authorization);
  const { owner, phone } = await pairPhone(
    { client, url },
    { canDeleteFiles: false, role: "administration" },
  );
  const refused = await phone.access.downloaders.post({ canDeleteFiles: true, userName: "radarr" });
  expect(refused.status).toBe(403);
  success(await phone.access.downloaders.post({ canDeleteFiles: false, userName: "radarr" }));

  const removal = { "delete-local-data": true, ids: ["0".repeat(40)] };
  expect((await rpc.call("torrent-remove", removal)).result).toContain("was not added");
  const device = owner.access.devices({ id });
  success(await device.patch({ canDeleteFiles: false }));
  expect((await rpc.call("torrent-remove", removal)).result).toContain("not allowed");
  success(await device.patch({ role: "playback" }));
  expect(await openedStatus(rpc)).toBe(403);
});
