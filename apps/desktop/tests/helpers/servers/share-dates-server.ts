import { instance } from "../../../src/api/lib/instance";

await import("./long-check.ts");
await import("./share-dates.ts");
const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", idleTimeout: 30, port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
