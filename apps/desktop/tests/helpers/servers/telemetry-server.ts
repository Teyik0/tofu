import { instance } from "../../../src/api/lib/instance";
import { logOperation } from "../../../src/api/lib/logger.plugin";

Object.assign(instance, { profile: "release" });

process.on("message", () => {
  logOperation("error", {
    component: "storage",
    context: { paths: ["/Users/private-name/Private Movie.mkv"] },
    dataDir: "/Users/private-name",
    error: Object.assign(new Error("ENOSPC: /Users/private-name/Private Movie.mkv"), {
      code: "ENOSPC",
    }),
    operation: "access",
  });
  logOperation("error", {
    component: "torrent",
    error: Object.assign(
      new Error("Private Movie.mkv failed", { cause: { code: "TrackerRefused" } }),
      { code: "/Users/private-name/Private Movie.mkv" },
    ),
    operation: "announce",
  });
});

await import("./migrated-server");
