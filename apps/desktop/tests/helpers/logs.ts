import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { waitFor } from "./poll";

async function written(folder: string) {
  if (!existsSync(folder)) {
    return "";
  }
  const names = await readdir(folder);
  const files = await Promise.all(names.map((name) => readFile(join(folder, name), "utf8")));
  return files.join("\n");
}

export async function flushedLogs(directory: string, url: string) {
  await fetch(`${url}/api/session`);
  return await waitFor(
    () => written(join(directory, "state", "logs")),
    (logs) => logs.includes("/api/session"),
  );
}
