import { mock } from "bun:test";
import { existsSync } from "node:fs";
import os from "node:os";

const unavailable = process.env.TOFU_TEST_WORKER_FIXTURE;
if (!unavailable?.endsWith("binding-unavailable")) {
  throw new Error("The interface fixture requires its state file path");
}
const nativeInterfaces = os.networkInterfaces;

// Simulate a VPN disappearing at the native OS boundary; all sockets still use real loopback.
mock.module("node:os", () => {
  const networkInterfaces = () => {
    const interfaces = nativeInterfaces();
    if (existsSync(unavailable)) {
      return interfaces;
    }
    const loopback = Object.values(interfaces)
      .flatMap((items) => items ?? [])
      .find((item) => item.address === "127.0.0.1");
    if (!loopback) {
      throw new Error("The interface fixture requires IPv4 loopback");
    }
    return { ...interfaces, "tofu-test-interface": [loopback] };
  };
  return { ...os, default: { ...os, networkInterfaces }, networkInterfaces };
});
