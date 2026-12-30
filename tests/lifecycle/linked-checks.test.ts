import { expect, test } from "bun:test";
import { link } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { completedLibrary, largeEmptyFile, smallFile } from "../helpers/completed-library";
import { waitFor } from "../helpers/poll";
import { damageSilently } from "../helpers/storage";

const seedingMax = process.platform === "win32" ? 28 : 224;

test("checking many torrents with hard-linked files at once marks only the damaged one", async () => {
  await using app = await application();
  const files = [
    ...Array.from({ length: 48 }, () => largeEmptyFile(4)),
    ...Array.from({ length: seedingMax }, smallFile),
  ];
  const torrents = await completedLibrary(app, files, { verified: true });
  const linked = torrents.slice(0, 48);
  await Promise.all(
    linked.map(({ name }) => link(join(app.downloadPath, name), join(app.directory, name))),
  );
  const [damaged, ...healthy] = linked;
  if (!damaged) {
    throw new Error("The library has no linked torrent");
  }
  await damageSilently(app.directory, damaged.id, {
    path: join(app.downloadPath, damaged.name),
    position: 1,
  });
  const { client } = await app.start();
  const rows = async () => success(await client.state.get({ query: { detail: "false" } })).torrents;
  await waitFor(
    rows,
    (all) => all.filter(({ status }) => status === "seeding").length === seedingMax,
    60_000,
  );
  const answers = await Promise.all(
    linked.map(async ({ id }) => await client.torrents({ id }).verify.post()),
  );
  expect(answers.map(({ error }) => error?.value)).toEqual(linked.map(() => undefined));
  const checked = new Map((await rows()).map((row) => [row.id, row]));
  expect(
    healthy.map(({ id }) => checked.get(id)).filter((row) => row?.error || row?.progress !== 1),
  ).toEqual([]);
  expect(success(await client.torrents({ id: damaged.id }).host.get())).toMatchObject({
    storageIssue: { paths: [damaged.name] },
  });
}, 240_000);
