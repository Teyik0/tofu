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

async function halfSent(url: string, path: string, headers: Record<string, string>, body: string) {
  const { host, hostname, port } = new URL(url);
  const socket = connect(Number(port), hostname);
  await once(socket, "connect");
  const answer = text(socket);
  const lines = Object.entries({
    Host: host,
    ...headers,
    Connection: "close",
    "Content-Length": `${body.length}`,
    "Content-Type": "application/json",
  }).map(([name, value]) => `${name}: ${value}`);
  socket.write([`POST ${path} HTTP/1.1`, ...lines, "", body.slice(0, 1)].join("\r\n"));
  return () => {
    socket.write(body.slice(1));
    return answer;
  };
}

test("a request still open when its device is removed changes nothing", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const { cookie, device, laptop, ownerBrowser } = await administrator(client, url);
  const complete = await halfSent(
    url,
    "/api/access/assistants",
    { Cookie: cookie, Origin: url },
    JSON.stringify({ canDeleteFiles: false, label: "Late", role: "administration" }),
  );
  const answeredAfterOpenRequest = laptop.state.get();
  success(await answeredAfterOpenRequest);
  await Bun.sleep(250);
  success(await ownerBrowser.access.devices({ id: device.id }).delete());

  const received = await complete();
  expect(received).toStartWith("HTTP/1.1 401");
  expect(received).toContain("Your access to this server ended");
  expect(success(await ownerBrowser.access.devices.get()).map((item) => item.label)).not.toContain(
    "Late",
  );
});

test("a removed assistant cannot read the library with a request still open", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const { device, token } = success(
    await client.access.assistants.post({
      canDeleteFiles: false,
      label: "Reader",
      role: "playback",
    }),
  );
  const list = [
    url,
    "/mcp",
    {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "list_torrents",
    },
    JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "tofu-test", version: "1.0.0" },
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        },
        arguments: {},
        name: "list_torrents",
      },
    }),
  ] as const;
  const allowed = await halfSent(...list);
  expect(await allowed()).toContain("destinations");

  const complete = await halfSent(...list);
  await Bun.sleep(250);
  success(await client.access.devices({ id: device.id }).delete());
  const received = await complete();
  expect(received).toContain("Your access to this server ended");
  expect(received).not.toContain("destinations");
});
