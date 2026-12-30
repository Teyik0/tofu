import { instance } from "../../../src/api/lib/instance";

Object.assign(instance, { container: true });

const { default: app } = await import("../../../src/server");

app.listen({ hostname: "127.0.0.1", port: instance.port });

process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
