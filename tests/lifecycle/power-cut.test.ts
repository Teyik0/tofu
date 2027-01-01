import { expect, test } from "bun:test";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { peer } from "../helpers/peer";
import { waitFor } from "../helpers/poll";
import { breakDisk, cutPowerAt, defaultDurability, loseUnsyncedSaves } from "../helpers/power-cut";

type Application = Awaited<ReturnType<typeof application>>;
type Server = Awaited<ReturnType<Application["start"]>>;
type Peer = Awaited<ReturnType<typeof peer>>;

const entry = "tests/helpers/servers/power-cut-server.ts";

async function downloaded(app: Application, source: Peer) {
  const server = await app.start();
  success(await server.client.torrents.post({ paused: false, source: source.magnet }));
  await waitFor(
    async () => success(await server.client.torrents({ id: source.id }).get()),
    ({ status }) => status === "seeding",
  );
  await server.stop();
}

const remove = ({ client }: Server, { id }: Peer) =>
  client
    .torrents({ id })
    .delete({ deleteFiles: true }, { headers: { "idempotency-key": "power-cut" } });

test("a deletion cut off at its first file completes at the next start", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  await downloaded(app, source);
  let server = await app.start();
  await cutPowerAt(app.directory, "rm");
  await Promise.allSettled([remove(server, source)]);
  await server.child.exited;
  await loseUnsyncedSaves(app.directory, server);

  server = await app.start();
  expect(success(await server.client.state.get()).torrents).toHaveLength(0);
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(false);
});

test("a deletion touches no file while the disk refuses to save", async () => {
  await using source = await peer();
  await using app = await application({ entry });
  await downloaded(app, source);
  const server = await app.start();
  await breakDisk(app.directory);
  expect((await remove(server, source)).status).toBeGreaterThanOrEqual(400);
  expect(await Bun.file(join(app.downloadPath, source.filename)).exists()).toBe(true);
});

test("the database waits for the disk only where Tofu asks for it", async () => {
  await using app = await application({ entry });
  await app.start();
  expect(await defaultDurability(app.directory)).toEqual({ fullfsync: 0, synchronous: 1 });
});
