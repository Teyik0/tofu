import { instance } from "../../../src/api/lib/instance";

Object.assign(instance, { container: true });

await import("./updates-server.ts");
