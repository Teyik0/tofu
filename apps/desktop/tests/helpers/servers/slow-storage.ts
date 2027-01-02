import { mock } from "bun:test";
import fs from "node:fs";

// Delay the native file-read callbacks so real storage verification spans queue ticks.
for (const operation of ["read", "readv"] as const) {
  Reflect.set(
    fs,
    operation,
    new Proxy(fs[operation], {
      apply(target, receiver, args) {
        const callback = args.at(-1);
        if (typeof callback !== "function") {
          return Reflect.apply(target, receiver, args);
        }
        return Reflect.apply(target, receiver, [
          ...args.slice(0, -1),
          (...values: unknown[]) => {
            setTimeout(() => Reflect.apply(callback, undefined, values), 50);
          },
        ]);
      },
    }),
  );
}

// Bun snapshots named builtin imports; instrument those bindings as well as the default SDK object.
mock.module("node:fs", () => ({ ...fs, default: fs }));
