import { existsSync, readFileSync } from "node:fs";
import { copyFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const databaseFiles = ["tofu.sqlite", "tofu.sqlite-wal"];

export type FatalStep = "chmod" | "link" | "rm" | "unlink";

export function cutPowerAt(directory: string, step: FatalStep, times = 1) {
  return writeFile(join(directory, "state", "fatal-step"), `${step} ${times}`);
}

export function breakDisk(directory: string) {
  return writeFile(join(directory, "state", "broken-disk"), "");
}

export function repairDisk(directory: string) {
  return rm(join(directory, "state", "broken-disk"));
}

export async function holdDisk(directory: string) {
  const held = join(directory, "state", "held-disk");
  await writeFile(held, "");
  return () => rm(held);
}

export function syncing(directory: string) {
  return existsSync(join(directory, "state", "syncing", "tofu.sqlite"));
}

export async function defaultDurability(directory: string) {
  return (await Bun.file(join(directory, "state", "durability")).json()) as {
    fullfsync: number;
    synchronous: number;
  };
}

export function syncs(directory: string) {
  const counted = join(directory, "state", "syncs");
  return existsSync(counted) ? Number(readFileSync(counted, "utf8")) : 0;
}

export async function loseUnsyncedSaves(
  directory: string,
  server: { child: Bun.Subprocess; kill: () => Promise<void> },
  databaseFolder = join(directory, "state"),
) {
  await server.kill();
  await rm(join(directory, "state", "fatal-step"), { force: true });
  const databases = await readdir(databaseFolder);
  await Promise.all(
    databases
      .filter((name) => name.startsWith("tofu.sqlite"))
      .map((name) => rm(join(databaseFolder, name), { force: true })),
  );
  await Promise.all(
    databaseFiles.map((name) =>
      copyFile(join(directory, "state", "synced", name), join(databaseFolder, name)),
    ),
  );
}
