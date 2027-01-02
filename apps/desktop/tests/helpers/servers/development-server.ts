import { instance } from "../../../src/api/lib/instance";

const { default: app } = await import("../../../src/server");
app.listen({ development: true, hostname: "127.0.0.1", port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
