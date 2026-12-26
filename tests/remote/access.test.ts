import { expect, test } from "bun:test";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";

test("an invitation grants device access and revocation invalidates its session", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Phone",
      role: "playback",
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
  expect((await client.session.get()).status).toBe(401);
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Phone",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  const pairing = success(paired);
  if (!("device" in pairing)) {
    throw new Error("The invitation was not redeemed");
  }
  const { device } = pairing;
  const phone = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  expect(success(await phone.session.get()).caller).toMatchObject({
    kind: "device",
    role: "playback",
  });
  success(await phone.state.get());
  expect(success(await owner.access.devices.get())).toContainEqual(
    expect.objectContaining({ id: device.id }),
  );
  success(await owner.access.devices({ id: device.id }).delete());
  expect((await phone.session.get()).status).toBe(401);
  expect((await phone.state.get()).status).toBe(401);
  expect(success(await owner.access.devices.get()).some((item) => item.id === device.id)).toBe(
    false,
  );
});

test("public login pages render without exposing the library or protected endpoints", async () => {
  await using app = await application({ entry: "tests/helpers/servers/development-server.ts" });
  const { client, url } = await app.start();
  success(
    await client.connections.put({
      enabled: true,
      proxyOrigin: "https://tofu.example.test",
      transport: "proxy",
    }),
  );
  await Promise.all(
    [
      "/pair",
      "/signed-out",
      "/session-transfer",
      "/reconnect",
      "/pair?_furin=data",
      "/signed-out?_furin=data",
      "/session-transfer?_furin=data",
      "/reconnect?_furin=data",
    ].map(async (path) => {
      const response = await fetch(`${url}${path}`);
      expect(response.status).toBe(200);
      const document = await response.text();
      expect(document).toContain('"dashboard":null');
      expect(document).not.toContain('"torrents":');
      expect(document).not.toContain('"destinations":');
      expect(document).not.toContain(app.directory);
      if (!path.includes("?")) {
        // The login layout renders its brand mark instead of the workspace sidebar.
        expect(document).toContain('src="/favicon.ico"');
        expect(document).not.toContain('data-slot="sidebar-wrapper"');
        const assets = [...document.matchAll(/(?:src|href)="(?<asset>[^"#]+\.(?:js|css))"/gu)]
          .map((match) => match.groups?.asset)
          .filter(
            (asset): asset is string =>
              asset !== undefined && (asset.startsWith("/_client/") || asset.startsWith("/_bun/")),
          );
        expect(assets.length).toBeGreaterThan(0);
        const responses = await Promise.all(assets.map((asset) => fetch(`${url}${asset}`)));
        await Promise.all(
          responses.map(async (asset) => {
            expect(asset.status).toBe(200);
            await asset.arrayBuffer();
          }),
        );
      }
    }),
  );
  expect((await client.session.get()).status).toBe(401);
  expect((await client.state.get()).status).toBe(401);
  expect((await client.access.devices.get()).status).toBe(401);
  const privatePage = await fetch(`${url}/`, {
    headers: { accept: "text/html" },
    redirect: "manual",
  });
  expect(privatePage.status).toBe(302);
  expect(privatePage.headers.get("location")).toBe("/signed-out");
}, 30_000);

// Two server startups and shutdowns retain their individual deadlines within the test budget.
test("a persistent HTTPS browser session survives a new client and a server restart", async () => {
  await using app = await application();
  const { client, stop, url } = await app.start();
  const origin = "https://tofu.example.test";
  const forwarded = { origin, "x-forwarded-host": "tofu.example.test" };
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Safari on iPhone",
      role: "playback",
    }),
  );
  success(await client.connections.put({ enabled: true, proxyOrigin: origin, transport: "proxy" }));
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Safari on iPhone",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: forwarded },
  );
  const pairing = success(paired);
  if (!("device" in pairing)) {
    throw new Error("The invitation was not redeemed");
  }
  const header = paired.response.headers.get("set-cookie");
  expect(header).toStartWith("__Host-tofu-");
  expect(header).toContain("Max-Age=31536000");
  expect(header).toContain("Path=/");
  expect(header).toContain("HttpOnly");
  expect(header).toContain("Secure");
  expect(header).toContain("SameSite=Strict");
  expect(header).not.toContain("Domain=");
  const cookie = sessionCookie(paired.response);
  const reopened = treaty<Api>(url, { headers: { ...forwarded, cookie } }).api;
  expect(success(await reopened.session.get()).caller.id).toBe(pairing.device.id);

  await stop();
  const restarted = await app.start();
  const phone = treaty<Api>(restarted.url, { headers: { ...forwarded, cookie } }).api;
  expect(success(await phone.session.get()).caller.id).toBe(pairing.device.id);
  success(await phone.state.get());
  success(await phone.auth.logout.post());
  expect((await phone.session.get()).status).toBe(401);
}, 60_000);

test("remote grants restrict management, file deletion and access outside storage roots", async () => {
  await using source = await peer();
  await using app = await application();
  const { client, url } = await app.start();
  success(await client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await client.torrents({ id: source.id }).get()),
    (torrent) => torrent.status === "seeding",
  );
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Phone",
      role: "playback",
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
      label: "Phone",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  const pairing = success(paired);
  if (!("device" in pairing)) {
    throw new Error("The invitation was not redeemed");
  }
  const { device } = pairing;
  const phone = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  const library = success(await phone.state.get());
  expect(library.torrents).toHaveLength(1);
  expect(JSON.stringify(library)).not.toContain(app.directory);
  expect((await phone.torrents({ id: source.id }).files({ index: "0" }).content.get()).status).toBe(
    200,
  );
  expect((await phone.torrents({ id: source.id }).pause.post({})).status).toBe(403);
  expect((await phone.torrents({ id: source.id }).host.get()).status).toBe(403);
  expect((await phone.access.devices.get()).status).toBe(403);
  expect(
    (
      await phone.desktop
        .servers({ id: crypto.randomUUID() })
        .threads({ threadId: "default" })
        .torrents({ torrentId: source.id })
        .get()
    ).status,
  ).toBe(403);

  success(await owner.access.devices({ id: device.id }).patch({ role: "management" }));
  success(await phone.torrents({ id: source.id }).pause.post({}));
  // Remote devices cannot make the server fetch its own loopback or private network services.
  for (const internal of [`${url}/.well-known/tofu`, "http://localhost:1/a.torrent"]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each refused source is checked in turn.
    const refused = await phone.torrents.post({ paused: true, source: internal });
    expect(refused.status).toBe(403);
  }
  expect((await phone.torrents({ id: source.id }).delete({ deleteFiles: true })).status).toBe(403);
  expect((await phone.settings.patch({ downloadLimit: 1 })).status).toBe(403);
  expect(
    (await phone.torrents({ id: source.id }).files({ index: "999" }).content.get()).status,
  ).toBe(404);

  success(await owner.access.devices({ id: device.id }).patch({ role: "administration" }));
  expect(
    (
      await phone.destinations.post({
        downloadPath: join(app.directory, "outside"),
        name: "Outside",
      })
    ).status,
  ).toBe(403);
  const roots = success(await phone["storage-roots"].get());
  const [root] = roots;
  if (!root) {
    throw new Error("The server did not expose its storage root");
  }
  expect(root.path).toBeNull();
  expect(
    (
      await phone.destinations["within-root"].post({
        folder: "../escape",
        name: "Escape",
        rootId: root.id,
      })
    ).status,
  ).toBe(400);
  expect(success(await owner.state.get()).torrents).toHaveLength(1);
  expect(new Uint8Array(await Bun.file(join(app.downloadPath, source.filename)).bytes())).toEqual(
    new Uint8Array(source.bytes),
  );
});

test("invitations end with their issuer and failed pairing attempts are limited per client", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const administration = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Laptop",
      role: "administration",
    }),
  );
  const later = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Tablet",
      role: "playback",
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
      label: "Laptop",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: administration.secret,
    },
    { headers: { origin: url } },
  );
  const pairing = success(paired);
  if (!("device" in pairing)) {
    throw new Error("The invitation was not redeemed");
  }
  const laptop = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  const issued = success(
    await laptop.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Phone",
      role: "playback",
    }),
  );
  success(await owner.access.devices({ id: pairing.device.id }).delete());
  const orphan = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Phone",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: issued.secret,
    },
    { headers: { origin: url } },
  );
  expect(orphan.status).toBe(410);

  // The loopback test peer stands in for the network companion, which sets X-Forwarded-For.
  const guess = later.code.startsWith("ZZZ") ? "YYYYY-YYYYY" : "ZZZZZ-ZZZZZ";
  const guesses = await Promise.all(
    Array.from({ length: 30 }, () =>
      client.auth.pair.post(
        {
          code: guess,
          kind: "browser",
          label: "Guess",
          nonce: crypto.randomUUID().replaceAll("-", ""),
        },
        { headers: { origin: url, "x-forwarded-for": "203.0.113.7" } },
      ),
    ),
  );
  expect(guesses.map((result) => result.status)).toEqual(Array.from({ length: 30 }, () => 401));
  const limited = await client.auth.pair.post(
    {
      code: later.code,
      kind: "browser",
      label: "Tablet",
      nonce: crypto.randomUUID().replaceAll("-", ""),
    },
    { headers: { origin: url, "x-forwarded-for": "203.0.113.7" } },
  );
  expect(limited.status).toBe(429);
  success(
    await client.auth.pair.post(
      {
        code: later.code,
        kind: "browser",
        label: "Tablet",
        nonce: crypto.randomUUID().replaceAll("-", ""),
      },
      { headers: { origin: url, "x-forwarded-for": "203.0.113.8" } },
    ),
  );
});
