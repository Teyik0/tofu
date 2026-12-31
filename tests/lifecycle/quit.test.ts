import { expect, test } from "bun:test";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";

test("Quit in Settings answers, then closes the app, and never for another device", async () => {
  await using app = await application({ entry: "tests/helpers/servers/desktop-server.ts" });
  const { child, client, url } = await app.start();
  const invitation = success(
    await client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Laptop",
      role: "administration",
    }),
  );
  const sharing = await client.connections.put({
    enabled: true,
    proxyOrigin: "https://tofu.example.test",
    transport: "proxy",
  });
  success(sharing);
  const paired = await client.auth.pair.post(
    {
      kind: "browser",
      label: "Laptop",
      nonce: crypto.randomUUID().replaceAll("-", ""),
      secret: invitation.secret,
    },
    { headers: { origin: url } },
  );
  success(paired);
  const laptop = treaty<Api>(url, {
    headers: { cookie: sessionCookie(paired.response), origin: url },
  }).api;
  expect((await laptop.desktop.quit.post()).status).toBe(403);
  await Bun.sleep(1000);
  expect(child.exitCode).toBeNull();

  const owner = treaty<Api>(url, {
    headers: { cookie: sessionCookie(sharing.response), origin: url },
  }).api;
  expect(success(await owner.desktop.quit.post())).toEqual({ ok: true });
  expect(await child.exited).toBe(0);
});

test("a server without the desktop app cannot be closed from Settings", async () => {
  await using app = await application();
  const { client } = await app.start();
  expect((await client.desktop.quit.post()).status).toBe(409);
  await Bun.sleep(1000);
  success(await client.session.get());
});
