import { Elysia, ElysiaStatus } from "elysia";
import type { LogLevel } from "evlog";
import { createLogger, toMiddlewareOptions } from "evlog";
import type { FrameworkRequestHandle } from "evlog/toolkit";
import {
  bindStreamingResponseLifecycle,
  defineFrameworkIntegration,
  shouldDeferEmitForResponse,
} from "evlog/toolkit";
import { createLoggerStorage } from "evlog/toolkit/storage";

import { config } from "../../../evlog.config";

const { storage, useLogger } = createLoggerStorage(
  "API request. Make sure the route plugin uses loggerPlugin and is mounted under /api.",
  "tofu:logger",
);

const integration = defineFrameworkIntegration<Request>({
  attachLogger: () => undefined,
  extractRequest: ({ headers, method, url }) => ({
    headers,
    method,
    path: new URL(url).pathname,
  }),
  name: "tofu-elysia",
  storage,
});

const options = toMiddlewareOptions(config);
const requests = new WeakMap<Request, FrameworkRequestHandle>();
const inflight = new WeakSet<object>();

export function logOperation(level: LogLevel, fields: Record<string, unknown>) {
  const request = storage.getStore();
  if (request && inflight.has(request)) {
    request.set({ operations: [{ level, ...fields }] });
    return;
  }
  const log = createLogger(fields);
  log.setLevel(level);
  log.emit();
}

export const loggerPlugin = new Elysia({
  name: "tofu-logger",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .wrap((fetch) => (request, ...rest) => {
    const handle = integration.start(request, options);
    if (handle.skipped) {
      return fetch(request, ...rest);
    }
    requests.set(request, handle);
    inflight.add(handle.logger);
    handle.logger.set({ component: "api", operation: "request" });
    return handle.runWith(() => fetch(request, ...rest));
  })
  .onError("global", ({ error, request }) => {
    requests.get(request)?.logger.error(error instanceof Error ? error : String(error));
  })
  .mapResponse("global", ({ request, responseValue }) => {
    const handle = requests.get(request);
    if (!(
      handle &&
      responseValue instanceof Response &&
      shouldDeferEmitForResponse(responseValue)
    )) {
      return;
    }
    requests.delete(request);
    return bindStreamingResponseLifecycle(responseValue, async ({ error, status }) => {
      if (request.signal.aborted && status < 500) {
        handle.logger.setLevel("warn");
        inflight.delete(handle.logger);
        await handle.finish({ status: 499 });
        return;
      }
      inflight.delete(handle.logger);
      await handle.finish({ error, status });
    });
  })
  .onAfterResponse("global", ({ defer, request, responseValue, set }) => {
    const handle = requests.get(request);
    if (!handle) {
      return;
    }
    requests.delete(request);
    const sent =
      responseValue instanceof Response ? responseValue.status : Number(set.status ?? 200);
    const status = request.signal.aborted && sent < 500 ? 499 : sent;
    if (status >= 400) {
      handle.logger.setLevel(status >= 500 ? "error" : "warn");
    }
    if (responseValue instanceof ElysiaStatus) {
      handle.logger.set({ problem: responseValue.response });
    }
    defer(async () => {
      inflight.delete(handle.logger);
      await handle.finish({ status });
    });
  })
  .derive("plugin", () => ({ log: useLogger() }));
