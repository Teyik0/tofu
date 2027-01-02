import { mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

const folders = Array.from({ length: 64 }, (_, index) => `${index}`);

async function numbered(path: string) {
  const { ino } = await stat(path, { bigint: true });
  return { exact: ino, path, rounded: Number(ino) };
}

async function twins(directory: string, create: (path: string) => Promise<unknown>) {
  const workspace = await mkdtemp(join(directory, "twins-"));
  for (let round = 0; round < 400; round += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: Each round reuses the file records that the previous one freed.
    const made = await Promise.all(
      folders.map(async (name) => {
        const path = join(workspace, name);
        await create(path);
        return await numbered(path);
      }),
    );
    const [one, other] =
      made
        .map(({ exact, path, rounded }) => [
          path,
          made.find((folder) => folder.rounded === rounded && folder.exact !== exact)?.path,
        ])
        .find((paths) => paths[1]) ?? [];
    if (one && other) {
      const kept = [join(directory, "recorded"), join(directory, "stranger")] as const;
      await rename(one, kept[0]);
      await rename(other, kept[1]);
      await rm(workspace, { recursive: true });
      return { recorded: kept[0], stranger: kept[1] };
    }
    await Promise.all(made.map(({ path }) => rm(path, { recursive: true })));
  }
  throw new Error("No two entries of this drive share a rounded number");
}

export const twinFolders = (directory: string) => twins(directory, (path) => mkdir(path));

export const twinFiles = (directory: string) => twins(directory, (path) => writeFile(path, ""));

export async function swapFolders(recorded: string, stranger: string) {
  await rename(recorded, `${recorded}-away`);
  await rename(stranger, recorded);
}
