import { expect, test } from "bun:test";

import { TORRENT_CURSOR_HEADER } from "../../src/lib/protocol";
import { torrentReplica } from "../../src/lib/torrent-replica";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";

test("live state sends only changed torrents and recovers missed updates, removals and restarts", async () => {
  await using app = await application();
  let { client, stop } = await app.start();
  const ids = ["a", "b", "c"].map((digit) => digit.repeat(40));
  await Promise.all(
    ids.map(async (id) =>
      success(await client.torrents.post({ paused: true, source: `magnet:?xt=urn:btih:${id}` })),
    ),
  );
  const [tagged = "", removed = ""] = ids;
  const read = async (headers: Record<string, string>) =>
    success(await client.state.get({ headers, query: { detail: "false" } }));
  const replica = torrentReplica();
  const first = await read(replica.headers());
  expect(first.torrentChanges).toMatchObject({ complete: true, removed: [] });
  replica.apply(first);
  const behind = replica.headers();
  const quiet = await read(behind);
  expect(quiet.torrentChanges.complete).toBe(false);
  expect(quiet.torrents).toEqual([]);

  success(await client.bulk.post({ action: "tags", add: ["new"], ids: [tagged], remove: [] }));
  const changed = await read(behind);
  expect(changed.torrents.map((torrent) => torrent.id)).toEqual([tagged]);
  expect(replica.apply(changed)).toEqual((await read({})).torrents);
  expect(replica.apply(quiet).find((torrent) => torrent.id === tagged)?.tags).toEqual(["new"]);

  success(await client.torrents({ id: removed }).delete({ deleteFiles: false }));
  const missed = await read(behind);
  expect(missed.torrentChanges.removed).toEqual([removed]);
  expect(missed.torrents.map((torrent) => torrent.id)).toEqual([tagged]);
  expect(replica.apply(await read(replica.headers()))).toEqual((await read({})).torrents);

  expect((await read({ [TORRENT_CURSOR_HEADER]: "unknown" })).torrentChanges.complete).toBe(true);
  await stop();
  ({ client, stop } = await app.start());
  const restarted = await read(replica.headers());
  expect(restarted.torrentChanges.complete).toBe(true);
  expect(replica.apply(restarted)).toHaveLength(2);
});
