import { expect, test } from "bun:test";

import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { basic, connect, downloader } from "../helpers/transmission-rpc";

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
  expect((await fetch(`${url}/transmission/rpc`, { headers: { ...shared, cookie } })).status).toBe(
    401,
  );
  expect((await fetch(`${url}/api/state`, { headers: { authorization } })).status).toBe(401);

  const revoked = await fetch(`${url}/api/access/devices/${id}`, {
    headers: { cookie, origin: url },
    method: "DELETE",
  });
  expect(revoked.status).toBe(200);
  expect((await remote.open()).status).toBe(401);
});

test("repeated wrong passwords are refused for a minute", async () => {
  await using app = await application();
  const { url } = await app.start();
  const guess = downloader(url, basic("sonarr", "wrong"));
  for (let attempt = 0; attempt < 30; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Each failure must be recorded before the next.
    expect((await guess.open()).status).toBe(401);
  }
  expect((await guess.open()).status).toBe(429);
});
