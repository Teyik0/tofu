import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmod, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { container, containerServer, pairWith, redemption } from "../helpers/container";
import { flushedLogs } from "../helpers/logs";
import { basic } from "../helpers/transmission-rpc";

const publicOrigin = "https://tofu.example.test";
const PAIRING_LINK = /https:\/\/tofu\.example\.test\/pair#i=[\w-]{22}\n/u;

function through(url: string, host: string, path: string, init: RequestInit = {}) {
  return fetch(`${url}${path}`, {
    redirect: "manual",
    ...init,
    headers: { host, ...init.headers },
  });
}

test("the printed code makes one browser the owner of a container", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { client, url } = await tofu.start();
  const code = await tofu.nextCode(1);

  expect((await client.session.get()).status).toBe(401);
  expect((await client.settings.get()).status).toBe(401);
  const opened = await fetch(url, { headers: { accept: "text/html" }, redirect: "manual" });
  expect(opened.headers.get("location")).toBe("/pair");

  const answers = await Promise.all(
    ["First", "Second"].map((label) =>
      client.auth.pair.post(redemption(code, label), { headers: { origin: url } }),
    ),
  );
  expect(answers.map(({ status }) => status).toSorted((left, right) => left - right)).toEqual([
    200, 410,
  ]);
  const cookie = answers.find(({ status }) => status === 200)?.response.headers.get("set-cookie");
  expect(cookie).toContain("HttpOnly");
  expect(cookie).toContain("SameSite=Strict");
  expect(cookie).not.toContain("Secure");

  const owner = treaty<Api>(url, {
    headers: { cookie: cookie?.split(";")[0] ?? "", origin: url },
  }).api;
  expect(success(await owner.session.get())).toMatchObject({
    caller: { canDeleteFiles: true, deviceKind: "browser", profileId: "owner", role: "owner" },
    capabilities: { administer: true, deleteFiles: true, hostNative: false, owner: true },
  });
  success(await owner.connections.certificate.get());
  expect(success(await owner.access.devices.get())).toMatchObject([{ owner: true }]);

  const logs = await flushedLogs(app.directory, url);
  expect(logs).not.toContain(code);
  expect(logs).not.toContain(code.replace("-", ""));
  const state = join(app.directory, "state");
  const databases = (await readdir(state)).filter((name) => name.startsWith("tofu.sqlite"));
  const stored = await Promise.all(databases.map((name) => Bun.file(join(state, name)).text()));
  expect(stored.join("\n")).toContain("Owner");
  expect(stored.join("\n")).not.toContain(code);
  expect(stored.join("\n")).not.toContain(code.replace("-", ""));
}, 30_000);

test("a container prints its port, never an address that may be wrong", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { url } = await tofu.start();
  const code = await tofu.nextCode(1);
  const printed = await tofu.printed();
  expect(printed).toContain(
    `Open http://<address of this machine>:${new URL(url).port}/pair and enter the code ${code}`,
  );
  expect(printed).not.toContain("#i=");
});

test("five wrong tries end the printed code", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { client, stop, url } = await tofu.start();
  const code = await tofu.nextCode(1);
  const wrong = `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}`;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Each try follows the previous one.
    const refused = await client.auth.pair.post(redemption(wrong), { headers: { origin: url } });
    expect(refused.status).toBe(401);
  }
  const late = await client.auth.pair.post(redemption(code), { headers: { origin: url } });
  expect(late.status).toBe(410);

  await stop();
  const restarted = await tofu.start();
  const next = await tofu.nextCode(2);
  expect(next).not.toBe(code);
  expect((await pairWith(restarted.url, next)).device.owner).toBe(true);
}, 30_000);

test("a restart ends the earlier code and prints another only when it is needed", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const first = await tofu.start();
  const unused = await tofu.nextCode(1);
  await first.stop();

  const second = await tofu.start();
  const code = await tofu.nextCode(2);
  const refused = await second.client.auth.pair.post(redemption(unused), {
    headers: { origin: second.url },
  });
  expect(refused.status).toBe(401);
  const owner = await pairWith(second.url, code);
  await second.stop();

  const third = await tofu.start();
  const restored = treaty<Api>(third.url, { headers: { cookie: owner.cookie } }).api;
  expect(success(await restored.session.get()).capabilities.owner).toBe(true);
  expect(await tofu.codes()).toHaveLength(2);
  await third.stop();

  const fourth = await tofu.start({ TOFU_PAIR: "1" });
  const another = await pairWith(fourth.url, await tofu.nextCode(3), "Another owner");
  expect(success(await another.client.access.devices.get()).map(({ owner: is }) => is)).toEqual([
    true,
    true,
  ]);
}, 60_000);

test("an owner removes another, and a new code follows the last one", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { stop, url } = await tofu.start();
  const first = await pairWith(url, await tofu.nextCode(1), "First");
  await stop();
  const { url: address } = await tofu.start({ TOFU_PAIR: "1" });
  const second = await pairWith(address, await tofu.nextCode(2), "Second");
  const remaining = treaty<Api>(address, {
    headers: { cookie: first.cookie, origin: address },
  }).api;

  success(await remaining.access.devices({ id: second.device.id }).delete());
  expect((await second.client.session.get()).status).toBe(401);
  expect(await tofu.codes()).toHaveLength(2);

  success(await remaining.auth.logout.post());
  expect((await remaining.session.get()).status).toBe(401);
  const code = await tofu.nextCode(3);
  expect((await pairWith(address, code)).device.owner).toBe(true);
}, 60_000);

test("an administrator cannot change, remove, reconnect or become an owner", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { client, url } = await tofu.start();
  const owner = await pairWith(url, await tofu.nextCode(1));
  const invitation = success(
    await owner.client.access.invitations.post({
      canDeleteFiles: true,
      expiresInMinutes: 10,
      label: "Administrator",
      role: "administration",
    }),
  );
  const { client: administrator, device } = await pairWith(url, invitation.code, "Administrator");
  expect(device.owner).toBe(false);
  expect(success(await administrator.session.get()).capabilities).toMatchObject({
    administer: true,
    owner: false,
  });
  const target = administrator.access.devices({ id: owner.device.id });
  expect((await target.patch({ label: "Renamed" })).status).toBe(403);
  expect((await target.delete()).status).toBe(403);
  expect((await target.reconnections.post({ origin: url })).status).toBe(403);
  success(await administrator.access.devices["revoke-others"].post());
  expect(success(await owner.client.session.get()).capabilities.owner).toBe(true);
  expect((await administrator.connections.certificate.get()).status).toBe(403);

  const own = owner.client.access.devices({ id: owner.device.id });
  expect((await own.patch({ role: "playback" })).status).toBe(403);
  success(await own.patch({ label: "Living room" }));
  const linked = await client.auth.pair.post({ ...redemption(invitation.code), kind: "server" });
  expect(linked.status).toBe(410);
}, 30_000);

test("the printed code does not link another server", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { client, url } = await tofu.start();
  const code = await tofu.nextCode(1);
  const linked = await client.auth.pair.post({ ...redemption(code), kind: "server" });
  expect(linked.status).toBe(403);
  expect((await pairWith(url, code)).device.owner).toBe(true);
});

test("a container answers addresses that no website can point at it", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { url } = await tofu.start();
  const { port } = new URL(url);
  const code = await tofu.nextCode(1);
  const accepted = [
    "192.168.1.20",
    "[fd00::20]",
    "nas",
    "NAS",
    "nas.local",
    "nas.lan",
    "nas.home.arpa",
    "tofu.internal",
    "localhost",
  ];
  const refused = [
    "evil.example",
    "tofu.example.test",
    "nas.local.evil.example",
    "192.168.1.20.nip.io",
  ];
  await Promise.all(
    accepted.map(async (host) => {
      const answer = await through(url, `${host}:${port}`, "/.well-known/tofu");
      expect(answer.status, host).toBe(200);
    }),
  );
  await Promise.all(
    refused.map(async (host) => {
      const answers = await Promise.all(
        ["/.well-known/tofu", "/pair", "/health", "/transmission/rpc"].map((path) =>
          through(url, `${host}:${port}`, path, {
            headers: { "x-forwarded-host": `192.168.1.20:${port}` },
          }),
        ),
      );
      expect(
        answers.map(({ status }) => status),
        host,
      ).toEqual([403, 403, 403, 403]);
    }),
  );
  expect(await (await through(url, `evil.example:${port}`, "/pair")).text()).toContain(
    "TOFU_PUBLIC_URL",
  );

  const pair = (headers: Record<string, string>) =>
    through(url, `nas:${port}`, "/api/auth/pair", {
      body: JSON.stringify(redemption(code)),
      headers: { "content-type": "application/json", ...headers },
      method: "POST",
    });
  expect((await pair({ origin: "http://evil.example" })).status).toBe(403);
  expect((await pair({ origin: `http://nas:${Number(port) + 1}` })).status).toBe(403);
  expect((await pair({ "sec-fetch-site": "cross-site" })).status).toBe(403);
  expect((await pair({ origin: `http://nas:${port}` })).status).toBe(200);
}, 30_000);

test("proxy headers count only when the public address is set", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const plain = await tofu.start();
  const { host } = new URL(plain.url);
  const forwarded = {
    accept: "application/json",
    "content-type": "application/json",
    origin: publicOrigin,
    "x-forwarded-for": "203.0.113.7",
    "x-forwarded-host": "tofu.example.test",
    "x-forwarded-proto": "https",
  };
  const pair = (address: string, printedCode: string) =>
    through(address, host, "/api/auth/pair", {
      body: JSON.stringify(redemption(printedCode)),
      headers: forwarded,
      method: "POST",
    });
  expect((await pair(plain.url, await tofu.nextCode(1))).status).toBe(403);
  const guess = (index: number) =>
    through(plain.url, host, "/api/auth/pair", {
      body: JSON.stringify(redemption("00000-00000")),
      headers: {
        "content-type": "application/json",
        origin: plain.url,
        "x-forwarded-for": `203.0.113.${index}`,
      },
      method: "POST",
    });
  const guesses = await Promise.all(Array.from({ length: 31 }, (_, index) => guess(index)));
  expect(guesses.filter(({ status }) => status === 429)).toHaveLength(1);
  await plain.stop();

  const published = await tofu.start({ TOFU_PUBLIC_URL: `${publicOrigin}/` });
  const code = await tofu.nextCode(2);
  const printed = await tofu.printed();
  expect(printed).toMatch(PAIRING_LINK);
  expect(printed).not.toContain("?i=");
  const direct = await through(published.url, "tofu.example.test", "/pair", {
    headers: { accept: "text/html" },
  });
  expect(direct.status).toBe(200);
  const answer = await through(published.url, new URL(published.url).host, "/api/auth/pair", {
    body: JSON.stringify(redemption(code)),
    headers: forwarded,
    method: "POST",
  });
  expect(answer.status).toBe(200);
  expect(answer.headers.get("set-cookie")).toContain("__Host-");
  expect(answer.headers.get("set-cookie")).toContain("Secure");
}, 60_000);

test("wrong codes from a shared address block neither the owner nor an invitation link", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { client, url } = await tofu.start();
  const code = await tofu.nextCode(1);
  const pair = (body: Parameters<typeof client.auth.pair.post>[0]) =>
    client.auth.pair.post(body, { headers: { origin: url } });
  const wrong = redemption(code.startsWith("000") ? "11111-11111" : "00000-00000");
  await Promise.all(Array.from({ length: 30 }, () => pair(wrong)));
  expect((await pair(wrong)).status).toBe(429);

  const owner = await pairWith(url, code);
  expect(owner.device.owner).toBe(true);
  const invitation = success(
    await owner.client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 1440,
      label: "Guest",
      role: "playback",
    }),
  );
  expect((await pair(redemption(invitation.code))).status).toBe(429);
  const { code: _, ...link } = { ...redemption(""), secret: invitation.secret };
  expect((await pair({ ...link, preview: true })).status).toBe(200);
  expect((await pair(link)).status).toBe(200);
}, 30_000);

test("the limit on wrong codes counts the address the proxy adds, not one the visitor sends", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { url } = await tofu.start({ TOFU_PUBLIC_URL: publicOrigin });
  const { host } = new URL(url);
  const guess = (addresses: string) =>
    through(url, host, "/api/auth/pair", {
      body: JSON.stringify(redemption("00000-00000")),
      headers: {
        "content-type": "application/json",
        origin: publicOrigin,
        "x-forwarded-for": addresses,
        "x-forwarded-host": "tofu.example.test",
        "x-forwarded-proto": "https",
      },
      method: "POST",
    });
  const guesses = await Promise.all(
    Array.from({ length: 31 }, (_, index) => guess(`203.0.113.${index}, 198.51.100.9`)),
  );
  expect(guesses.filter(({ status }) => status === 429)).toHaveLength(1);
  expect((await guess("198.51.100.9, 203.0.113.1")).status).toBe(401);
}, 30_000);

test("the stored form of the printed code cannot be searched without the running server", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  await tofu.start();
  const code = (await tofu.nextCode(1)).replace("-", "");
  using database = new Database(join(app.directory, "state", "tofu.sqlite"), { readonly: true });
  const stored = database.query<{ codeHash: string }, []>("SELECT codeHash FROM invitations").all();
  const plain = new Bun.CryptoHasher("sha256").update(code).digest("hex");
  expect(stored).toHaveLength(1);
  expect(stored[0]?.codeHash).toStartWith(code.slice(0, 3));
  expect(stored[0]?.codeHash).not.toContain(plain);
}, 30_000);

test.skipIf(process.platform === "win32")(
  "only the account that runs Tofu can read its database",
  async () => {
    await using app = await application({ entry: containerServer });
    const tofu = container(app);
    const state = join(app.directory, "state");
    const modes = async () => {
      const names = (await readdir(state)).filter((name) => name.startsWith("tofu.sqlite"));
      const found = await Promise.all(names.map((name) => stat(join(state, name))));
      return found.map(({ mode }) => mode % 0o1000);
    };
    const { stop } = await tofu.start();
    expect(await modes()).toEqual([0o600, 0o600, 0o600]);
    await stop();
    await chmod(join(state, "tofu.sqlite"), 0o644);
    await tofu.start();
    expect(await modes()).toEqual([0o600, 0o600, 0o600]);
  },
  30_000,
);

test("a link from a guest cannot replace the connection of a browser", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { client, url } = await tofu.start();
  const owner = await pairWith(url, await tofu.nextCode(1));
  const invitation = success(
    await owner.client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Guest",
      role: "administration",
    }),
  );
  const guest = await pairWith(url, invitation.code, "Guest");
  const { secret } = success(await guest.client.auth["session-transfers"].post());
  const refused = await owner.client.auth["session-transfers"].redeem.post({ secret });
  expect(refused.status).toBe(409);
  expect(refused.response.headers.get("set-cookie")).toBeNull();
  const received = await client.auth["session-transfers"].redeem.post(
    { secret },
    { headers: { origin: url } },
  );
  expect(received.status).toBe(200);
}, 30_000);

test("a reconnection code from a guest cannot replace the connection of a browser", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { client, url } = await tofu.start();
  const owner = await pairWith(url, await tofu.nextCode(1));
  const invitation = success(
    await owner.client.access.invitations.post({
      canDeleteFiles: false,
      expiresInMinutes: 10,
      label: "Guest",
      role: "administration",
    }),
  );
  const guest = await pairWith(url, invitation.code, "Guest");

  const reconnection = success(
    await owner.client.access.devices({ id: guest.device.id }).reconnections.post({ origin: url }),
  );
  const scan = {
    browserSecret: "a".repeat(43),
    label: "Browser",
    secret: reconnection.secret,
  };
  expect((await owner.client.auth.reconnections.claim.post(scan)).status).toBe(409);
  expect(
    (await client.auth.reconnections.claim.post(scan, { headers: { origin: url } })).status,
  ).toBe(200);
}, 30_000);

test("the device list names who added an assistant, even after that owner is removed", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { stop, url } = await tofu.start();
  const first = await pairWith(url, await tofu.nextCode(1), "First");
  await stop();
  const restarted = await tofu.start({ TOFU_PAIR: "1" });
  const second = await pairWith(restarted.url, await tofu.nextCode(2), "Second");
  success(
    await second.client.access.assistants.post({
      canDeleteFiles: false,
      label: "Assistant",
      role: "management",
    }),
  );
  const remaining = treaty<Api>(restarted.url, {
    headers: { cookie: first.cookie, origin: restarted.url },
  }).api;
  const assistant = async () =>
    success(await remaining.access.devices.get()).find(({ kind }) => kind === "assistant");
  expect(await assistant()).toMatchObject({ addedBy: { label: "Second", removed: false } });
  success(await remaining.access.devices({ id: second.device.id }).delete());
  expect(await assistant()).toMatchObject({ addedBy: { label: "Second", removed: true } });
}, 60_000);

test("no page opens inside a frame", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { url } = await tofu.start();
  const owner = await pairWith(url, await tofu.nextCode(1));
  for (const [path, cookie] of [
    ["/pair", ""],
    ["/", owner.cookie],
    ["/settings/connections", owner.cookie],
  ] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: Each page renders in turn.
    const page = await through(url, new URL(url).host, path, {
      headers: { accept: "text/html", cookie },
    });
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
  }
}, 30_000);

test("a container refuses to start with an unusable public address", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  await expect(tofu.start({ TOFU_PUBLIC_URL: "tofu.example.test/downloads" })).rejects.toThrow(
    "TOFU_PUBLIC_URL must be an address without a path",
  );
}, 30_000);

test("losing the container setting closes the network instead of opening it", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { stop, url } = await tofu.start();
  const owner = await pairWith(url, await tofu.nextCode(1));
  await stop();
  const lost = await tofu.start({ TOFU_CONTAINER: "" });
  const { host } = new URL(lost.url);
  const network = `192.168.1.20:${new URL(lost.url).port}`;
  const answers = await Promise.all(
    ["/api/session", "/pair", "/health"].map((path) =>
      through(lost.url, network, path, { headers: { cookie: owner.cookie } }),
    ),
  );
  expect(answers.map(({ status }) => status)).toEqual([403, 403, 403]);
  expect((await through(lost.url, host, "/health")).status).toBe(200);
  expect(await tofu.codes()).toHaveLength(1);

  success(
    await lost.client.connections.put({
      enabled: true,
      proxyOrigin: publicOrigin,
      transport: "proxy",
    }),
  );
  const former = treaty<Api>(lost.url, {
    headers: { cookie: owner.cookie, origin: lost.url },
  }).api;
  expect(success(await former.session.get())).toMatchObject({
    caller: { role: "administration" },
    capabilities: { owner: false },
  });
}, 60_000);

test("the Transmission endpoint of a container always asks for its password", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { url } = await tofu.start();
  const owner = await pairWith(url, await tofu.nextCode(1));
  const rpc = (headers: Record<string, string> = {}) =>
    through(url, `nas:${new URL(url).port}`, "/transmission/rpc", { headers });
  expect((await rpc()).status).toBe(401);
  expect((await rpc({ cookie: owner.cookie })).status).toBe(401);
  expect((await rpc({ authorization: basic("sonarr", "guess") })).status).toBe(401);
  const { password } = success(
    await owner.client.access.downloaders.post({ canDeleteFiles: false, userName: "sonarr" }),
  );
  expect((await rpc({ authorization: basic("sonarr", password) })).status).toBe(409);
  expect((await rpc({ authorization: basic("sonarr", password), origin: url })).status).toBe(403);
});

test("the health check says only that the server answers", async () => {
  await using app = await application({ entry: containerServer });
  const tofu = container(app);
  const { url } = await tofu.start();
  const answer = await fetch(`${url}/health`);
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe("ok");
});
