import "@teyik0/furin/server-only";
import { existsSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { Context, Effect, Exit, Layer, Result, Scope } from "effect";
import { problem } from "elysia";

import { instance } from "../../../lib/instance";
import type { TailscaleCommand, TailscaleStatus } from "./model";

type Companion = ReturnType<typeof Bun.spawn<"pipe", "pipe", "ignore">>;

const extension = process.platform === "win32" ? ".exe" : "";
const directory = join(instance.dataDir, "tailscale");
const certificates = join(instance.dataDir, "tls");
const binary = [
  process.env.TOFU_TSNET_BINARY,
  join(dirname(Bun.main), `tofu-tsnet${extension}`),
  join(process.cwd(), "runtime", `tofu-tsnet${extension}`),
].find((path) => path && existsSync(path));

const make = Effect.gen(function* () {
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<TailscaleStatus>>>();
  let child: Companion | null = null;
  let starting: Promise<void> | null = null;
  let closing = false;
  // The scope of the most recent companion; a replaced companion is released before the next spawn.
  let owned: Scope.Closeable | null = null;

  async function receive(companion: Companion) {
    const decoder = new TextDecoder();
    let buffer = "";

    await using cleanup = new AsyncDisposableStack();
    cleanup.defer(() => {
      for (const response of pending.values()) {
        response.resolve({ error: "The network companion stopped", state: "stopped" });
      }
      pending.clear();
      if (child === companion) {
        child = null;
      }
    });
    const received = await Effect.runPromise(
      Effect.result(
        Effect.tryPromise(async () => {
          for await (const chunk of companion.stdout) {
            buffer += decoder.decode(chunk, { stream: true });
            if (buffer.length > 65_536) {
              companion.kill();
              break;
            }
            let newline = buffer.indexOf("\n");
            while (newline !== -1) {
              const response = JSON.parse(buffer.slice(0, newline)) as TailscaleStatus & {
                id: string;
              };
              buffer = buffer.slice(newline + 1);
              pending.get(response.id)?.resolve(response);
              pending.delete(response.id);
              newline = buffer.indexOf("\n");
            }
          }
        }),
      ),
    );
    if (Result.isFailure(received)) {
      // A failed native transport must terminate and settle every pending request.
      companion.kill();
    }
  }

  // Companion processes live in this scope. Shutdown refuses new work, waits for an in-flight
  // start, then stops the current companion.
  const companions = yield* Effect.acquireRelease(Scope.make(), (scope, exit) =>
    Effect.gen(function* () {
      closing = true;
      const startup = starting;
      if (startup) {
        yield* Effect.promise(() => startup);
      }
      yield* Scope.close(scope, exit);
    }),
  );

  const start = Effect.fn("Tailscale.start")(function* () {
    if (closing) {
      return problem(503, { detail: "The network companion is shutting down" });
    }
    if (starting) {
      const startup = starting;
      yield* Effect.promise(() => startup);
      if (!child) {
        return problem(503, { detail: "The network companion could not start" });
      }
      return;
    }
    if (child) {
      return;
    }
    if (!binary) {
      return problem(503, {
        detail: "The native network component is missing. Rebuild or reinstall Tofu",
      });
    }

    const startup = Promise.withResolvers<void>();
    starting = startup.promise;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        starting = null;
        startup.resolve();
      }),
    );

    const previous = owned;
    if (previous) {
      yield* Scope.close(previous, Exit.void);
    }
    const scope = yield* Scope.fork(companions);
    owned = scope;
    const started = yield* Effect.result(
      Effect.acquireRelease(
        Effect.tryPromise(async () => {
          await mkdir(directory, { mode: 0o700, recursive: true });
          await chmod(directory, 0o700);
          const companion = Bun.spawn([binary], {
            env: {
              ...process.env,
              TOFU_TLS_STATE_DIR: certificates,
              TOFU_TSNET_STATE_DIR: directory,
            },
            stderr: "ignore",
            stdin: "pipe",
            stdout: "pipe",
          });
          child = companion;
          return { companion, reading: receive(companion) };
        }),
        ({ companion, reading }) =>
          Effect.gen(function* () {
            if (companion.exitCode !== null) {
              return;
            }
            const timeout = setTimeout(() => companion.kill(), 3000);
            yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(timeout)));
            // EOF makes the native companion close both LAN and Tailscale listeners.
            companion.stdin.end();
            yield* Effect.promise(() => companion.exited);
          }).pipe(
            Effect.scoped,
            Effect.ensuring(
              Effect.gen(function* () {
                if (companion.exitCode === null) {
                  companion.kill();
                }
                yield* Effect.promise(() => companion.exited);
                yield* Effect.promise(() => reading);
              }),
            ),
          ),
      ).pipe(Scope.provide(scope)),
    );
    if (Result.isFailure(started)) {
      // Translate filesystem and process creation failures at the I/O boundary.
      return problem(503, { detail: "The network companion could not start" });
    }
  }, Effect.scoped);

  const request = Effect.fn("Tailscale.request")(function* (command: TailscaleCommand) {
    const companion = child;
    if (!companion || closing) {
      return problem(503, { detail: "The network companion is not running" });
    }
    const id = crypto.randomUUID();
    const response = Promise.withResolvers<TailscaleStatus>();
    pending.set(id, response);
    const timeout = setTimeout(() => {
      response.resolve({ error: "The network companion did not answer", state: "timeout" });
    }, 15_000);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        clearTimeout(timeout);
        pending.delete(id);
      }),
    );

    const sent = yield* Effect.result(
      Effect.tryPromise(async () => {
        companion.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
        await companion.stdin.flush();
      }),
    );
    if (Result.isFailure(sent)) {
      return problem(503, {
        detail: "The command could not be sent to the network companion",
      });
    }
    const result = yield* Effect.promise(() => response.promise);
    if (result.error) {
      return problem(503, { detail: result.error });
    }
    return result;
  }, Effect.scoped);

  return {
    binary,
    request,
    /** Whether a companion process is currently attached. */
    running: () => child !== null,
    start,
  };
});

/** The native network companion that serves the LAN ingress and the embedded Tailscale node. */
export class Tailscale extends Context.Service<Tailscale, Effect.Success<typeof make>>()(
  "tofu/access/tailscale",
) {}

export const tailscaleLayer = Layer.effect(Tailscale, make);
