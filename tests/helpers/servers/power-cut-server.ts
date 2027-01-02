import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";

const { rememberStartup } = await import("./power-cut.ts");
const { default: app } = await import("../../../src/server");
const { db } = await import("../../../src/api/lib/services-runtime");
rememberStartup();
writeFileSync(
  join(instance.dataDir, "durability"),
  JSON.stringify({
    fullfsync: db.$client.query<{ fullfsync: number }, []>("PRAGMA fullfsync").get()?.fullfsync,
    synchronous: db.$client.query<{ synchronous: number }, []>("PRAGMA synchronous").get()
      ?.synchronous,
  }),
);
app.listen({ hostname: "127.0.0.1", idleTimeout: 30, port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
