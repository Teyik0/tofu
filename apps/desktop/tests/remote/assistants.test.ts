import { expect, test } from "bun:test";

import { treaty } from "@elysia/eden";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";

const infoHash = "a1".repeat(20);

async function assistant(url: string, token: string, mode: "auto" | "legacy" = "auto") {
  const client = new Client(
    { name: "tofu-test", version: "1.0.0" },
    { versionNegotiation: { mode } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

function toolResult(result: Awaited<ReturnType<Client["callTool"]>>) {
  const [content] = result.content;
  if (content?.type !== "text") {
    throw new Error("The tool returned no text");
  }
  return { body: JSON.parse(content.text), failed: result.isError === true };
}

test("an assistant controls torrents through MCP within the access of its role", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const { token } = success(
    await client.access.assistants.post({
      canDeleteFiles: false,
      label: "Manager",
      role: "management",
    }),
  );
  const mcp = await assistant(url, token);
  const { tools } = await mcp.listTools();
  expect(tools.map(({ name }) => name).toSorted()).toEqual([
    "add_release",
    "add_torrent",
    "get_torrent",
    "list_torrents",
    "pause_torrent",
    "remove_torrent",
    "resume_torrent",
    "search_releases",
  ]);
  expect(tools.find(({ name }) => name === "remove_torrent")).toMatchObject({
    annotations: { destructiveHint: true, readOnlyHint: false },
    inputSchema: {
      properties: { deleteFiles: { type: "boolean" }, id: { type: "string" } },
      required: ["id", "deleteFiles"],
    },
  });

  const { body: library } = toolResult(await mcp.callTool({ name: "list_torrents" }));
  expect(library.viewer.caller).toMatchObject({ deviceKind: "assistant", role: "management" });
  const added = await mcp.callTool({
    arguments: {
      destinationId: library.destinations[0].id,
      paused: true,
      source: `magnet:?xt=urn:btih:${infoHash}&dn=assistant`,
    },
    name: "add_torrent",
  });
  expect(toolResult(added)).toEqual({ body: { id: infoHash }, failed: false });
  const target = { id: infoHash };
  expect(
    toolResult(await mcp.callTool({ arguments: target, name: "get_torrent" })).body,
  ).toMatchObject(target);
  expect(toolResult(await mcp.callTool({ arguments: target, name: "resume_torrent" })).failed).toBe(
    false,
  );
  expect(toolResult(await mcp.callTool({ arguments: target, name: "pause_torrent" })).failed).toBe(
    false,
  );
  expect(
    toolResult(
      await mcp.callTool({ arguments: { paused: "yes", source: "" }, name: "add_torrent" }),
    ),
  ).toMatchObject({ body: { status: 422 }, failed: true });
  expect((await mcp.callTool({ arguments: { id: ".." }, name: "pause_torrent" })).isError).toBe(
    true,
  );
  expect(
    toolResult(
      await mcp.callTool({ arguments: { ...target, deleteFiles: true }, name: "remove_torrent" }),
    ),
  ).toMatchObject({ body: { status: 403 }, failed: true });

  const reader = success(
    await client.access.assistants.post({
      canDeleteFiles: false,
      label: "Reader",
      role: "playback",
    }),
  );
  const readerMcp = await assistant(url, reader.token);
  expect(
    toolResult(await readerMcp.callTool({ arguments: target, name: "pause_torrent" })),
  ).toMatchObject({ body: { status: 403 }, failed: true });

  expect(
    toolResult(
      await mcp.callTool({ arguments: { ...target, deleteFiles: false }, name: "remove_torrent" }),
    ).failed,
  ).toBe(false);
  expect(success(await client.state.get()).torrents).toEqual([]);
  await expect(assistant(url, token, "legacy")).rejects.toThrow("Unsupported protocol version");
});

test("an assistant token opens only the MCP endpoint of a desktop app without remote access", async () => {
  await using app = await application();
  const first = await app.start();
  const created = success(
    await first.client.access.assistants.post({
      canDeleteFiles: false,
      label: "Claude Code",
      role: "administration",
    }),
  );
  await first.stop();

  const desktop = await app.start({ desktop: true });
  expect((await fetch(`${desktop.url}/mcp`, { method: "POST" })).status).toBe(403);
  const authorized = treaty<Api>(desktop.url, {
    headers: { authorization: `Bearer ${created.token}` },
  }).api;
  expect((await authorized.state.get()).status).toBe(403);
  const local = await assistant(desktop.url, created.token);
  expect(toolResult(await local.callTool({ name: "list_torrents" })).failed).toBe(false);
});

test("an assistant token opens only the MCP endpoint of a shared server until it is revoked", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const created = success(
    await client.access.assistants.post({
      canDeleteFiles: false,
      label: "Claude Code",
      role: "administration",
    }),
  );
  const sharing = await client.connections.put({
    enabled: true,
    proxyOrigin: "https://tofu.example.test",
    transport: "proxy",
  });
  success(sharing);
  const administrator = treaty<Api>(url, {
    headers: { cookie: sessionCookie(sharing.response), origin: url },
  }).api;
  const shared = await assistant(url, created.token);
  expect(toolResult(await shared.callTool({ name: "list_torrents" })).failed).toBe(false);
  const outside = treaty<Api>(url, {
    headers: { authorization: `Bearer ${created.token}` },
  }).api;
  expect((await outside.state.get()).status).toBe(401);
  expect(
    (
      await fetch(`${url}/mcp`, {
        headers: { authorization: `Bearer ${created.token}`, origin: "https://other.test" },
        method: "POST",
      })
    ).status,
  ).toBe(403);

  success(await administrator.access.devices({ id: created.device.id }).delete());
  expect(
    (
      await fetch(`${url}/mcp`, {
        headers: { authorization: `Bearer ${created.token}` },
        method: "POST",
      })
    ).status,
  ).toBe(401);
});

test("a server without remote access refuses a revoked, missing or forwarded assistant token", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const created = success(
    await client.access.assistants.post({
      canDeleteFiles: false,
      label: "Claude Code",
      role: "playback",
    }),
  );
  const authorization = `Bearer ${created.token}`;
  await assistant(url, created.token);
  const forwarded = await fetch(`${url}/mcp`, {
    headers: { authorization, "x-forwarded-for": "203.0.113.7" },
    method: "POST",
  });
  expect(forwarded.status).toBe(403);
  expect((await fetch(`${url}/mcp`, { method: "POST" })).status).toBe(403);

  success(await client.access.devices({ id: created.device.id }).delete());
  const revoked = await fetch(`${url}/mcp`, { headers: { authorization }, method: "POST" });
  expect(revoked.status).toBe(403);
});

test("only an assistant's token opens the MCP endpoint, whatever its path looks like", async () => {
  await using app = await application();
  const { client, url } = await app.start();
  const open = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${url}${path}`, {
      body: "{}",
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
    });
  expect((await open("/mcp")).status).toBe(403);
  expect((await open("/mcp/")).status).toBe(401);
  const sharing = await client.connections.put({
    enabled: true,
    proxyOrigin: "https://tofu.example.test",
    transport: "proxy",
  });
  success(sharing);
  const browser = { cookie: sessionCookie(sharing.response), origin: url };
  expect((await open("/mcp", browser)).status).toBe(401);
  expect((await open("/mcp/", browser)).status).toBe(401);
});
