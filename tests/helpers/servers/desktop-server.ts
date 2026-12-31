import type { DesktopContext } from "@teyik0/furin-electrobun/server";

const desktop = {
  async quit() {
    await Promise.resolve();
    process.emit("SIGTERM");
  },
} satisfies Pick<DesktopContext, "quit">;

Reflect.set(globalThis, Symbol.for("@teyik0/furin-electrobun/context/v1"), desktop);

await import("./migrated-server");
