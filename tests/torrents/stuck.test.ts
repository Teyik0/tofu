import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { application } from "../helpers/app";
import { success } from "../helpers/assert";
import { provisionalReuse } from "../helpers/reuse-recovery";

test("a library that a refused copy left closed opens again", async () => {
  await using app = await application();
  let server = await app.start();
  await server.stop();
  const original = join(app.directory, "original.bin");
  await Bun.write(original, new Uint8Array(65_536));
  const left = await provisionalReuse(app.directory, original, "file.bin", "b".repeat(40));
  await rm(left.linked);
  server = await app.start();
  expect(
    success(await server.client.torrents.reuse({ operationId: left.operationId }).get()).stage,
  ).toBe("failed");
  await server.stop();
  server = await app.start();
  success(await server.client.state.get());
}, 60_000);
