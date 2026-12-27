import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { application } from "../helpers/app";
import { sessionCookie, success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { remoteRelay } from "../helpers/remote-relay";

// This scenario includes four server lifecycles plus reconnects; each operation keeps its own deadline.
test("saved servers keep their threads and permissions independent when one goes offline", async () => {
  await using source = await peer();
  await using firstApp = await application();
  await using secondApp = await application();

  const [first, second] = await Promise.all([firstApp.start(), secondApp.start()]);
  await using relay = remoteRelay(first.url);
  await using unreachable = remoteRelay(first.url);
  await using desktopApp = await application();
  const desktop = await desktopApp.start();

  const targets = [
    {
      app: firstApp,
      name: "First server anime",
      remote: first,
      role: "playback" as const,
    },
    {
      app: secondApp,
      name: "Second server anime",
      remote: second,
      role: "management" as const,
    },
  ];

  const fixtures = await Promise.all(
    targets.map(async ({ app, remote, name, role }, index) => {
      const root = success(
        await remote.client["storage-roots"].post({
          name: "Library",
          path: app.directory,
        }),
      );
      const thread = success(
        await remote.client.destinations({ id: "default" }).put({
          downloadPath: join(app.directory, "anime"),
          name,
        }),
      );

      const invitation = success(
        await remote.client.access.invitations.post({
          canDeleteFiles: false,
          expiresInMinutes: 10,
          label: "Desktop",
          role,
        }),
      );

      const sharing = await remote.client.connections.put({
        enabled: true,
        proxyOrigin: "https://tofu.example.test",
        transport: "proxy",
      });
      success(sharing);

      // Pair through a relay that records the issued credential, then save the real routes.
      await using pairing = remoteRelay(remote.url);
      const paired = success(
        await desktop.client.desktop.servers.post({
          action: "pair",
          address: `${pairing.url}#i=${invitation.secret}`,
          label: "Desktop",
          temporary: true,
        }),
      );
      const [token] = pairing.control.tokens;
      const server = paired.servers.find((candidate) => candidate.origins.includes(pairing.url));
      if (!(token && server)) {
        throw new Error("The desktop did not pair with the server");
      }
      success(
        await desktop.client.desktop.servers.post({
          action: "save-server",
          id: server.serverId,
          origins: (index === 0 ? [unreachable.url, remote.url] : [remote.url]).join(" "),
        }),
      );

      return {
        connection: { server, token },
        identity: { id: server.serverId, name: server.name },
        owner: treaty<Api>(remote.url, {
          headers: { cookie: sessionCookie(sharing.response), origin: remote.url },
        }).api,
        root,
        thread,
      };
    }),
  );
  // The first server's first saved route stops answering.
  await unreachable[Symbol.asyncDispose]();

  const [firstFixture, secondFixture] = fixtures;
  if (!(firstFixture && secondFixture)) {
    throw new Error("Both remote server fixtures are required");
  }

  const page = await fetch(`${desktop.url}/thread/${firstFixture.identity.id}/default`);
  expect(page.status).toBe(200);
  const remoteHtml = await page.text();
  expect(remoteHtml).toContain("Confirming desktop access");

  const local = success(await desktop.client.state.get({ query: { detail: "false" } }));
  const localThread = local.destinations.find((thread) => thread.id === "default");
  if (!localThread) {
    throw new Error("The desktop must have its own default thread");
  }
  const localPath = `/thread/${local.server.id}/${localThread.id}`;
  const localPage = await fetch(`${desktop.url}${localPath}`);
  expect(localPage.status).toBe(200);
  const localHtml = await localPage.text();
  const localHeading = new RegExp(`<h1[^>]*>${RegExp.escape(localThread.name)}</h1>`, "u");
  expect(localHtml).toMatch(localHeading);
  expect(remoteHtml).not.toMatch(localHeading);
  expect(localHtml).toContain(`href="${localPath}"`);
  expect(localHtml).not.toContain("Confirming desktop access");
  const missing = await fetch(`${desktop.url}/thread/${local.server.id}/missing-thread`);
  expect(missing.status).toBe(404);

  const initial = await waitFor(
    async () =>
      success(await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get()),
    (state) => state.connection === "ready",
  );

  expect(initial.snapshot?.server).toEqual(firstFixture.identity);
  expect(initial.failure).toBeNull();

  const responses = await Promise.all([
    desktop.client.desktop.servers({ id: firstFixture.identity.id }).threads.get(),
    desktop.client.desktop.servers({ id: secondFixture.identity.id }).threads.get(),
  ]);

  for (const [index, response] of responses.entries()) {
    const fixture = fixtures[index];
    const other = fixtures[1 - index];
    if (!(fixture && other)) {
      throw new Error("Both remote server fixtures are required");
    }

    const result = success(response);

    expect(result.server).toEqual(fixture.identity);
    expect(result.threads).toContainEqual(
      expect.objectContaining({
        id: fixture.thread.id,
        name: fixture.thread.name,
      }),
    );
    expect(result.threads).not.toContainEqual(
      expect.objectContaining({ id: other.thread.id, name: other.thread.name }),
    );
    expect(result.capabilities).toMatchObject({
      administer: false,
      deleteFiles: false,
      manage: index === 1,
      owner: false,
    });

    const serialized = JSON.stringify(result);
    for (const fixtureSource of fixtures) {
      expect(serialized).not.toContain(fixtureSource.connection.token);
    }
    expect(serialized).not.toContain(firstApp.directory);
    expect(serialized).not.toContain(secondApp.directory);
  }

  const connected = success(
    await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get(),
  );

  expect(connected.connection).toBe("ready");
  expect(connected.snapshot?.server).toEqual(firstFixture.identity);
  expect(connected.snapshot?.threads).toContainEqual(
    expect.objectContaining({ id: firstFixture.thread.id }),
  );
  expect(connected.failure).toBeNull();

  const added = success(
    await firstFixture.owner.destinations["within-root"].post({
      folder: "live-anime",
      name: "Live anime",
      rootId: firstFixture.root.id,
    }),
  );
  await waitFor(
    async () =>
      success(await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get()),
    (state) => state.snapshot?.threads.some((thread) => thread.id === added.id) === true,
  );

  success(
    await firstFixture.owner.torrents.post({
      destinationId: added.id,
      paused: false,
      source: source.magnet,
    }),
  );
  const updated = await waitFor(
    async () =>
      success(await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get()),
    (state) => {
      const torrent = state.snapshot?.torrents.find((item) => item.id === source.id);
      return torrent?.name === source.filename && torrent.length === source.bytes.byteLength;
    },
  );
  expect(updated.snapshot?.torrents).toContainEqual(
    expect.objectContaining({
      destinationId: added.id,
      id: source.id,
      length: source.bytes.byteLength,
      name: source.filename,
    }),
  );

  const other = "c".repeat(40);
  const remoteIds = async () => {
    const state = success(
      await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get(),
    );
    return state.snapshot?.torrents.map((torrent) => torrent.id).toSorted();
  };
  success(
    await firstFixture.owner.torrents.post({
      paused: true,
      source: `magnet:?xt=urn:btih:${other}`,
    }),
  );
  await waitFor(remoteIds, (ids) => ids?.includes(other) === true);
  expect(await remoteIds()).toEqual([source.id, other].toSorted());
  success(await firstFixture.owner.torrents({ id: other }).delete({ deleteFiles: false }));
  await waitFor(remoteIds, (ids) => ids?.includes(other) === false);
  expect(await remoteIds()).toEqual([source.id]);
  const serialized = JSON.stringify(updated.snapshot);
  expect(serialized).not.toContain(firstApp.directory);
  expect(serialized).not.toContain(firstFixture.connection.token);

  success(
    await secondFixture.owner.torrents.post({
      destinationId: secondFixture.thread.id,
      paused: false,
      source: source.magnet,
    }),
  );
  await waitFor(
    async () => success(await secondFixture.owner.torrents({ id: source.id }).get()),
    (torrent) => torrent.files.length > 0,
  );

  const firstDetail = success(
    await desktop.client.desktop
      .servers({ id: firstFixture.identity.id })
      .threads({ threadId: added.id })
      .torrents({ torrentId: source.id })
      .get(),
  );
  const secondDetail = success(
    await desktop.client.desktop
      .servers({ id: secondFixture.identity.id })
      .threads({ threadId: secondFixture.thread.id })
      .torrents({ torrentId: source.id })
      .get(),
  );
  expect(firstDetail.server.id).toBe(firstFixture.identity.id);
  expect(firstDetail.torrent.destinationId).toBe(added.id);
  expect(secondDetail.server.id).toBe(secondFixture.identity.id);
  expect(secondDetail.torrent.destinationId).toBe(secondFixture.thread.id);
  expect(firstDetail.torrent.files).toContainEqual(
    expect.objectContaining({ length: source.bytes.byteLength, name: source.filename }),
  );
  expect(
    (
      await desktop.client.desktop
        .servers({ id: firstFixture.identity.id })
        .threads({ threadId: firstFixture.thread.id })
        .torrents({ torrentId: source.id })
        .get()
    ).status,
  ).toBe(404);
  for (const detail of [firstDetail, secondDetail]) {
    const encoded = JSON.stringify(detail);
    expect(encoded).not.toContain(firstApp.directory);
    expect(encoded).not.toContain(secondApp.directory);
    for (const fixture of fixtures) {
      expect(encoded).not.toContain(fixture.connection.token);
    }
  }

  success(
    await firstFixture.owner.access
      .devices({
        id: firstFixture.connection.server.deviceId,
      })
      .patch({ role: "management" }),
  );
  await waitFor(
    async () =>
      success(await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get()),
    (state) => state.snapshot?.capabilities.manage === true,
  );
  success(
    await firstFixture.owner.access
      .devices({
        id: firstFixture.connection.server.deviceId,
      })
      .patch({ role: "playback" }),
  );
  await waitFor(
    async () =>
      success(await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get()),
    (state) => state.connection === "ready" && state.snapshot.capabilities.manage === false,
  );

  await first.stop();

  const offline = await waitFor(
    async () =>
      success(await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get()),
    (state) => state.connection === "offline",
  );

  expect(offline.connection).toBe("offline");
  expect(offline.snapshot).toBeNull();
  expect(offline.failure).not.toBeNull();

  const stillConnected = success(
    await desktop.client.desktop.servers({ id: secondFixture.identity.id }).state.get(),
  );

  expect(stillConnected.connection).toBe("ready");
  expect(stillConnected.snapshot?.server).toEqual(secondFixture.identity);

  expect(stillConnected.snapshot?.threads).toContainEqual(
    expect.objectContaining({
      id: secondFixture.thread.id,
      name: secondFixture.thread.name,
    }),
  );
  expect(stillConnected.snapshot?.capabilities.manage).toBe(true);

  await firstApp.start({ port: Number(new URL(first.url).port) });
  const recovered = await waitFor(
    async () =>
      success(await desktop.client.desktop.servers({ id: firstFixture.identity.id }).state.get()),
    (state) => state.connection === "ready",
  );
  expect(recovered.snapshot?.threads).toContainEqual(expect.objectContaining({ id: added.id }));

  await using stalled = remoteRelay(first.url);
  success(
    await desktop.client.desktop.servers.post({
      action: "save-server",
      id: firstFixture.identity.id,
      origins: `${stalled.url} ${first.url}`,
    }),
  );
  stalled.control.identityHold = Promise.withResolvers<void>();

  const fallbackThreads = success(
    await desktop.client.desktop.servers({ id: firstFixture.identity.id }).threads.get(),
  );
  expect(fallbackThreads.server.id).toBe(firstFixture.identity.id);
  expect(fallbackThreads.threads).toContainEqual(expect.objectContaining({ id: added.id }));

  const fallbackDetail = success(
    await desktop.client.desktop
      .servers({ id: firstFixture.identity.id })
      .threads({ threadId: added.id })
      .torrents({ torrentId: source.id })
      .get(),
  );
  expect(fallbackDetail.server.id).toBe(firstFixture.identity.id);
  expect(fallbackDetail.torrent.id).toBe(source.id);

  success(
    await desktop.client.desktop.servers.post({
      action: "save-server",
      id: firstFixture.identity.id,
      origins: relay.url,
    }),
  );

  for (const origins of [[relay.url, first.url], undefined]) {
    const gate = {
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    relay.control.gate = gate;

    const reading = desktop.client.desktop.servers({ id: firstFixture.identity.id }).threads.get();
    // biome-ignore lint/performance/noAwaitInLoops: Each catalog change must finish before the next delayed read starts.
    await gate.entered.promise;
    success(
      await desktop.client.desktop.servers.post(
        origins
          ? { action: "save-server", id: firstFixture.identity.id, origins: origins.join(" ") }
          : { action: "forget", id: firstFixture.identity.id },
      ),
    );
    gate.release.resolve();
    const result = await reading;
    expect(result.status).toBe(409);
    expect(result.data).toBeNull();
    expect(
      success(await desktop.client.desktop.servers({ id: secondFixture.identity.id }).state.get())
        .connection,
    ).toBe("ready");
  }

  const beforeResponse = await fetch(`${desktop.url}/_furin/sync/changes`);
  expect(beforeResponse.status).toBe(200);
  const before = (await beforeResponse.json()) as { cursor: string };
  {
    using database = new Database(join(desktopApp.directory, "state", "tofu.sqlite"));
    database.exec("BEGIN IMMEDIATE");
    using transaction = new DisposableStack();
    transaction.defer(() => database.exec("ROLLBACK"));

    success(
      await secondFixture.owner.access
        .devices({ id: secondFixture.connection.server.deviceId })
        .delete(),
    );
    const blocked = await waitFor(
      async () =>
        success(
          await desktop.client.desktop.servers({ id: secondFixture.identity.id }).state.get({
            fetch: { signal: AbortSignal.timeout(20_000) },
          }),
        ),
      (state) => state.connection === "unauthorized",
      20_000,
    );
    expect(blocked.snapshot).toBeNull();
    expect(blocked.failure?.status).toBe(401);
    const lockedResponse = await fetch(`${desktop.url}/_furin/sync/changes`, {
      signal: AbortSignal.timeout(20_000),
    });
    expect(lockedResponse.status).toBe(200);
    const locked = (await lockedResponse.json()) as { cursor: string };
    expect(locked.cursor).toBe(before.cursor);
  }
  await waitFor(
    async () => {
      const response = await fetch(`${desktop.url}/_furin/sync/changes`);
      expect(response.status).toBe(200);
      return (await response.json()) as { cursor: string };
    },
    (updates) => updates.cursor !== before.cursor,
  );
  const revoked = await waitFor(
    async () =>
      success(await desktop.client.desktop.servers({ id: secondFixture.identity.id }).state.get()),
    (state) => state.connection === "unauthorized",
  );
  expect(revoked.snapshot).toBeNull();
  expect(revoked.failure?.status).toBe(401);
  expect(
    (
      await desktop.client.desktop
        .servers({ id: secondFixture.identity.id })
        .threads({ threadId: secondFixture.thread.id })
        .torrents({ torrentId: source.id })
        .get()
    ).status,
  ).toBe(401);
  await desktop.stop();
}, 120_000);

test("pairing with an unusable server address is refused with a 400", async () => {
  await using app = await application();
  const { client } = await app.start();
  for (const address of ["http://tofu.example.test", "https://user:secret@tofu.example.test"]) {
    // biome-ignore lint/performance/noAwaitInLoops: Each refused address is checked on its own.
    const refused = await client.desktop.servers.post({
      action: "pair",
      address,
      label: "Desktop",
      temporary: true,
    });
    expect(refused.status).toBe(400);
    expect(refused.data).toBeNull();
  }
});
