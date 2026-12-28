import { rm } from "node:fs/promises";
import { join } from "node:path";

import type { application } from "./app";
import { success } from "./assert";
import type { peer } from "./peer";

export type MoveControl =
  "after-commit" | "before-commit" | "copy" | "digest" | "hold" | "inspect" | "prune" | "reserved";

export interface CommitDurability {
  database: number;
  drive: boolean;
}

type Application = Awaited<ReturnType<typeof application>>;

export const moveServer = "tests/helpers/servers/interrupted-move-server.ts";

const controlPath = ({ directory }: Application) => join(directory, "state", "move-control");

export async function controlMoves(app: Application, controls: MoveControl[]) {
  await (controls.length > 0
    ? Bun.write(controlPath(app), controls.join(" "))
    : rm(controlPath(app), { force: true }));
}

export async function advanceClock(app: Application, minutes: number) {
  await Bun.write(join(app.directory, "state", "clock"), String(minutes * 60_000));
}

export async function openDigests({ directory }: Application) {
  const digests = Bun.file(join(directory, "state", "digests"));
  return (await digests.exists()) ? Number(await digests.text()) : 0;
}

export async function commitDurability({ directory }: Application): Promise<CommitDurability> {
  return await Bun.file(join(directory, "state", "commit-durability")).json();
}

export async function interruptedMove(
  app: Application,
  source: Awaited<ReturnType<typeof peer>>,
  controls: MoveControl[],
  library = join(app.directory, "library"),
) {
  await controlMoves(app, controls);
  const incomplete = join(app.directory, "incomplete");
  const server = await app.start();
  const destination = success(
    await server.client.destinations.post({
      downloadPath: library,
      incompletePath: incomplete,
      name: "Library",
    }),
  );
  success(
    await server.client.torrents.post({
      destinationId: destination.id,
      paused: false,
      source: source.magnet,
    }),
  );
  const { promise: late, resolve } = Promise.withResolvers<"late">();
  const deadline = setTimeout(() => resolve("late"), 20_000);
  const stopped = await Promise.race([server.child.exited, late]);
  clearTimeout(deadline);
  if (stopped === "late") {
    throw new Error("The move was not interrupted");
  }
  await server.stop();
  await controlMoves(app, []);
  return {
    destination,
    incomplete,
    library,
    original: join(incomplete, source.id, source.filename),
    target: join(library, source.filename),
  };
}
