import { readFileSync } from "node:fs";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";
import { NativeClient } from "../../../src/api/modules/torrents/helpers/native";

const deletedCodes = new Set(["ENOENT", ...(process.platform === "win32" ? ["EPERM"] : [])]);

function controlled(name: "failed-removal" | "held-removal", id: string) {
  const path = join(instance.dataDir, name);
  try {
    return readFileSync(path, "utf8").split("\n").includes(id);
  } catch (error) {
    if (deletedCodes.has((error as NodeJS.ErrnoException).code ?? "")) {
      return false;
    }
    throw error;
  }
}

NativeClient.prototype.remove = new Proxy(NativeClient.prototype.remove, {
  apply(target, client, [id, options, callback]: Parameters<NativeClient["remove"]>) {
    Reflect.apply(target, client, [
      id,
      options,
      async (error?: Error | null) => {
        while (controlled("held-removal", id)) {
          // biome-ignore lint/performance/noAwaitInLoops: The test decides when the engine answers.
          await Bun.sleep(20);
        }
        callback(
          controlled("failed-removal", id) ? new Error("The engine refused the removal") : error,
        );
      },
    ]);
  },
});
