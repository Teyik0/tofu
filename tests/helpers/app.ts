import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { treaty } from "@elysia/eden";

import type { Api } from "../../src/api";
import { waitFor } from "./poll";

// Each parallel test worker draws from its own range. Otherwise another worker's application can
// take a port checked free here before this child listens, and answer its readiness check.
const portRange = 20_000 + ((Number(process.env.BUN_TEST_WORKER_ID ?? "1") - 1) % 8) * 1500;
const issuedPorts = new Set<number>();

export function availablePort() {
  // bind(0) can hand a just-released port to the parallel test process before the child listens.
  // Ports below the ephemeral ranges (Linux 32768, macOS and Windows 49152) are never assigned so.
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = portRange + Math.floor(Math.random() * 1500);
    if (issuedPorts.has(port)) {
      continue;
    }
    try {
      Bun.listen({ hostname: "127.0.0.1", port, socket: { data: () => undefined } }).stop();
      issuedPorts.add(port);
      return port;
    } catch (error) {
      // Windows reports ports inside its excluded ranges as EACCES.
      if (!["EACCES", "EADDRINUSE"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
    }
  }
  throw new Error("No free test port below the ephemeral range");
}

/** Every native thread stack of a Windows process, read non-invasively with cdb. */
function nativeStacks(pid: number) {
  const debuggerPath = join(
    process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
    "Windows Kits\\10\\Debuggers\\x64\\cdb.exe",
  );
  if (!existsSync(debuggerPath)) {
    return `No native stacks: ${debuggerPath} is not installed.`;
  }
  const dump = Bun.spawnSync([debuggerPath, "-pv", "-p", String(pid), "-c", "~*kn 40; qd"], {
    timeout: 60_000,
  });
  return `Native stacks of the stalled application:\n${dump.stdout.toString()}\n${dump.stderr.toString()}`;
}

export async function application(options?: {
  container?: boolean;
  entry?: string;
  runtime?: string;
  provider?: string;
}) {
  const directory = await mkdtemp(join(tmpdir(), "tofu-integration-"));
  const downloadPath = join(directory, "downloads");
  const resources = new AsyncDisposableStack();
  resources.defer(() => rm(directory, { force: true, recursive: true }));

  return {
    directory,
    downloadPath,
    async start(listen?: {
      desktop?: boolean;
      env?: Record<string, string>;
      port?: number;
      onMessage?: (message: unknown) => void;
    }) {
      const shutdownPath = join(directory, `shutdown-${crypto.randomUUID()}`);
      const port = listen?.port ?? availablePort();
      const origin = `http://127.0.0.1:${port}`;
      const child = Bun.spawn(
        [
          options?.runtime ?? process.execPath,
          "--preload",
          join(import.meta.dir, "preload.ts"),
          options?.entry ?? "src/server.ts",
          String(port),
          directory,
        ],
        {
          cwd: join(import.meta.dir, "../.."),
          env: {
            ...process.env,
            DATABASE_URL: join(directory, "state", "tofu.sqlite"),
            FURIN_APP_DATA_DIR: undefined,
            NODE_ENV: "development",
            TOFU_CONTAINER: options?.container ? "1" : undefined,
            TOFU_DISCOVERY: "0",
            TOFU_TAILSCALE_CLI: join(directory, "tailscale-not-installed"),
            TOFU_TEST_DESKTOP: listen?.desktop ? "1" : undefined,
            TOFU_TEST_PROVIDER: options?.provider,
            TOFU_TEST_SHUTDOWN: process.platform === "win32" ? shutdownPath : undefined,
            ...listen?.env,
          },
          ipc: listen?.onMessage,
          stderr: "pipe",
          stdout: "pipe",
        },
      );
      const output = (async () => {
        const streams = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        return streams.join("\n");
      })();
      let stopped = false;
      async function stop() {
        if (stopped) {
          return;
        }
        stopped = true;
        let forced = false;
        const deadline = setTimeout(() => {
          forced = true;
          child.kill("SIGKILL");
        }, 8000);
        try {
          if (child.exitCode === null) {
            if (process.platform === "win32") {
              await Bun.write(shutdownPath, "shutdown");
            } else {
              child.kill("SIGTERM");
            }
          }
          const code = await child.exited;
          if (forced || code !== 0) {
            const failure = new Error(`Application shutdown failed (${code}).\n${await output}`);
            // Disposal errors can be wrapped in a SuppressedError that Bun prints without its causes.
            console.error(failure.message);
            throw failure;
          }
          const diagnostics = (await output).match(
            /^error\.Unexpected NTSTATUS=[^\r\n]*(?:\r?\n[^\r\n]+){0,40}/gmu,
          );
          if (diagnostics) {
            // The Windows engine traces unmapped NTSTATUS codes that it reports only as "Unexpected".
            console.error(diagnostics.join("\n"));
          }
        } finally {
          clearTimeout(deadline);
        }
      }
      async function kill() {
        stopped = true;
        child.kill("SIGKILL");
        await child.exited;
      }
      try {
        const url = await waitFor(
          async () => {
            if (child.exitCode !== null) {
              throw new Error(`Application startup failed.\n${await output}`);
            }
            try {
              const response = await fetch(`${origin}/.well-known/tofu`);
              return response.ok || (listen?.desktop && response.status === 403) ? origin : null;
            } catch {
              return null;
            }
          },
          (value) => value !== null,
          20_000,
        );
        if (!url) {
          throw new Error("Application did not publish its address");
        }
        resources.defer(stop);
        const client = treaty<Api>(url, {
          async onResponse(response) {
            if (response.headers.has("content-disposition")) {
              return await response.arrayBuffer();
            }
          },
        }).api;
        return { child, client, kill, stop, url };
      } catch (error) {
        if (child.exitCode === null && process.platform === "win32") {
          // A startup that never listens prints no error: report every native thread stack.
          console.error(nativeStacks(child.pid));
        }
        if (child.exitCode === null) {
          child.kill("SIGKILL");
        }
        await child.exited;
        throw new Error(`${String(error)}\n${await output}`, { cause: error });
      }
    },
    [Symbol.asyncDispose]: resources.disposeAsync.bind(resources),
  };
}
