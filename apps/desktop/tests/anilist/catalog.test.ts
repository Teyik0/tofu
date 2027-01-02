import { expect, test } from "bun:test";

import type { AniListSaveState } from "../../src/lib/anilist-autosave";
import { createAniListAutosave } from "../../src/lib/anilist-autosave";
import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { provider } from "../helpers/provider";

test("AniList catalog browsing and list edits use the provider and retain saved changes", async () => {
  await using upstream = provider();
  await using app = await application({
    entry: "tests/helpers/servers/providers-server.ts",
    provider: upstream.url,
  });
  const { client } = await app.start();
  const catalog = success(await client.anilist.catalog.post({ search: "Example" }));
  expect(catalog.media).toHaveLength(1);
  expect(catalog.media[0]).toMatchObject({ mediaId: 10, title: "Example" });
  success(
    await client.plugins({ id: "anilist" }).put({ apiKey: "test-anilist-token", enabled: true }),
  );
  success(await client.anilist.list.post({}));
  const editor = success(await client.anilist.entries({ mediaId: "10" }).editor.get());
  expect(editor.entry?.notes).toBe("");
  const saved = success(
    await client.anilist
      .entries({ mediaId: "10" })
      .editor.put({ notes: "Watch this weekend", status: "PAUSED" }),
  );
  expect(saved.entries[0]?.status).toBe("PAUSED");
  expect(upstream.state.writes).toEqual([
    {
      token: "Bearer test-anilist-token",
      variables: expect.objectContaining({
        mediaId: 10,
        notes: "Watch this weekend",
        status: "PAUSED",
      }),
    },
  ]);
  const reopened = success(await client.anilist.entries({ mediaId: "10" }).editor.get());
  expect(reopened.entry?.notes).toBe("Watch this weekend");
  expect(reopened.entry?.status).toBe("PAUSED");
});

test("AniList autosave persists edits arriving while the previous write finishes", async () => {
  await using upstream = provider();
  await using app = await application({
    entry: "tests/helpers/servers/providers-server.ts",
    provider: upstream.url,
  });
  const { client } = await app.start();
  success(
    await client.plugins({ id: "anilist" }).put({ apiKey: "test-anilist-token", enabled: true }),
  );
  success(await client.anilist.list.post({}));
  const written = Promise.withResolvers<void>();
  const reports: AniListSaveState[] = [];
  const autosave = createAniListAutosave({
    report: (state) => reports.push(state),
    write: async (changes) => {
      success(await client.anilist.entries({ mediaId: "10" }).editor.put(changes));
      written.resolve();
    },
  });
  const first = autosave.save({ notes: "First edit" });
  await written.promise;
  // Let the completed write resume its queue before the next edit is submitted.
  await Promise.resolve();
  const second = autosave.save({ notes: "Second edit" });
  await Promise.all([first, second]);
  expect(upstream.state.writes.map((write) => write.variables.notes)).toEqual([
    "First edit",
    "Second edit",
  ]);
  expect(reports.at(-1)?.status).toBe("saved");
  const editor = success(await client.anilist.entries({ mediaId: "10" }).editor.get());
  expect(editor.entry?.notes).toBe("Second edit");
});
