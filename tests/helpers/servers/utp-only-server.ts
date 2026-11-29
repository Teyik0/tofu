import { instance } from "../../../src/api/lib/instance";

// Test simulations replace native and runtime boundaries in this process.
await import("./reject-peer-tcp.ts");
await import("./reject-peer-process.ts");
const { default: app } = await import("../../../src/server");
app.listen({ hostname: "127.0.0.1", port: instance.port });
process.once("SIGTERM", async () => {
  await app.stop(true);
  process.exit(0);
});
