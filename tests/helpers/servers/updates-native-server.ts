import type { DesktopContext } from "@teyik0/furin-electrobun/server";
import { Effect } from "effect";

import { servicesRuntime } from "../../../src/api/lib/services-runtime";
import { Updates } from "../../../src/api/modules/updates/service";
import { sync } from "../../../src/sync";

const info: Awaited<ReturnType<DesktopContext["native"]["updateInfo"]>> = {
  error: "",
  hash: "integration-update",
  updateAvailable: true,
  updateReady: false,
  version: "99.0.0",
};

// Only the native host boundary is simulated; API routes and application services are real.
const desktop = {
  native: {
    async checkForUpdate() {
      await Bun.sleep(0);
      return { ...info };
    },
    async downloadUpdate() {
      await Bun.sleep(50);
      info.updateReady = true;
    },
    updateInfo: () => Promise.resolve({ ...info }),
  },
  updates: {
    async install() {
      await servicesRuntime.dispose();
      process.send?.({ type: "updates-installed" });
    },
  },
} satisfies {
  native: Pick<DesktopContext["native"], "checkForUpdate" | "downloadUpdate" | "updateInfo">;
  updates: DesktopContext["updates"];
};

const updates = await servicesRuntime.runPromise(Updates);
updates.attachNative(desktop as unknown as DesktopContext, (version) =>
  process.send?.({ type: "update-available", version }),
);

process.once("message", () => Effect.runPromise(updates.start(sync)));

await import("./migrated-server");
