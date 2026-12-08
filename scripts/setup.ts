import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";

import { resolveAniListClient } from "../src/api/modules/anilist/helpers/client";

const root = join(import.meta.dir, "..");
const runtime = join(root, "runtime");
await mkdir(runtime, { recursive: true });
await cp(join(root, "src/db/drizzle"), join(runtime, "drizzle"), { recursive: true });
await Bun.write(
  join(runtime, "anilist-client.json"),
  JSON.stringify(
    resolveAniListClient(
      process.env.NODE_ENV === "production" ? "release" : "dev",
      process.env.TOFU_ANILIST_CLIENT_ID,
    ),
  ),
);

await import("./build-tsnet");
