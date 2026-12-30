import { expect, test } from "bun:test";
import { once } from "node:events";
import { connect } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import type { AutomationDraft } from "../../src/api/modules/automation/model";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";

type Client = ReturnType<typeof treaty<Api>>["api"];

async function administrator(client: Client, url: string) {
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
  const pairing = success(paired);
  if (!("device" in pairing)) {
    throw new Error("The invitation was not redeemed");
  }
  const cookie = sessionCookie(paired.response);
  return {
    cookie,
    device: pairing.device,
    laptop: treaty<Api>(url, { headers: { cookie, origin: url } }).api,
    ownerBrowser: treaty<Api>(url, {
      headers: { cookie: sessionCookie(sharing.response), origin: url },
    }).api,
  };
}

function tracking(template: AutomationDraft, basePath: string, override?: string) {
  return {
    enabled: false,
    intervalMinutes: 60,
    organization: {
      basePath,
      mode: "per-anime" as const,
      overrides: override
        ? [{ destinationId: null, downloadPath: override, mediaId: 1, name: "Example" }]
        : [],
    },
    statuses: ["CURRENT" as const],
    template,
  };
}

test("administrators track lists only into folders inside the storage locations", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const draft = success(
    await client.automations.interpret.post({
      destinationId: "default",
      query: "Example in 1080p",
    }),
  );
  const inside = join(app.downloadPath, "Anime");
  const outside = join(app.directory, "outside");
  success(await client.anilist.subscriptions.post(tracking(draft, outside, outside)));
  const { laptop, ownerBrowser } = await administrator(client, url);

  expect((await laptop.anilist.subscriptions.post(tracking(draft, outside))).status).toBe(403);
  expect((await laptop.anilist.subscriptions.post(tracking(draft, inside, outside))).status).toBe(
    403,
  );
  expect(
    (await laptop.anilist.subscriptions.post(tracking(draft, `${inside}/../../outside`))).status,
  ).toBe(403);
  expect(success(await ownerBrowser.anilist.get()).subscriptions).toHaveLength(1);

  success(
    await laptop.anilist.subscriptions.post(tracking(draft, inside, join(inside, "Example"))),
  );
  expect(success(await ownerBrowser.anilist.get()).subscriptions).toHaveLength(2);
});

test("a request still open when its device is removed changes nothing", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const { cookie, device, laptop, ownerBrowser } = await administrator(client, url);
  const { host, hostname, port } = new URL(url);
  const body = JSON.stringify({ canDeleteFiles: false, label: "Late", role: "administration" });
  const socket = connect(Number(port), hostname);
  await once(socket, "connect");
  const answer = text(socket);
  socket.write(
    [
      "POST /api/access/assistants HTTP/1.1",
      `Host: ${host}`,
      `Origin: ${url}`,
      `Cookie: ${cookie}`,
      "Content-Type: application/json",
      `Content-Length: ${body.length}`,
      "Connection: close",
      "",
      body.slice(0, 1),
    ].join("\r\n"),
  );
  const answeredAfterOpenRequest = laptop.state.get();
  success(await answeredAfterOpenRequest);
  await Bun.sleep(250);
  success(await ownerBrowser.access.devices({ id: device.id }).delete());
  socket.write(body.slice(1));

  const received = await answer;
  expect(received).toStartWith("HTTP/1.1 401");
  expect(received).toContain("Your access to this server ended");
  expect(success(await ownerBrowser.access.devices.get()).map((item) => item.label)).not.toContain(
    "Late",
  );
});
