import "@teyik0/furin/server-only";
import { Context, Effect, ManagedRuntime } from "effect";
import { Elysia, ElysiaStatus, problem } from "elysia";

import { Database, settledOrLogged } from "./db";
import { servicesLayer } from "./services-layer";

export const servicesRuntime = ManagedRuntime.make(servicesLayer);

// A failed graph acquisition must release successful siblings before import rejects.
export const services = await Effect.runPromise(
  servicesRuntime.contextEffect.pipe(Effect.onError(() => servicesRuntime.disposeEffect)),
);

const reads = new Set(["GET", "HEAD", "OPTIONS"]);

export const db = Context.get(services, Database);
export const databasePlugin = new Elysia({
  name: "tofu-database-service",
  normalize: false,
  allowUnsafeValidationDetails: true,
})
  .decorate("db", db)
  .mapResponse("global", async ({ request, responseValue, set }) => {
    if (reads.has(request.method) || (await Effect.runPromise(settledOrLogged(db)))) {
      return;
    }
    const typed = responseValue instanceof ElysiaStatus || responseValue instanceof Response;
    if ((typed ? responseValue.status : Number(set.status ?? 200)) < 400) {
      const { response, status } = problem(500, {
        detail:
          "Tofu could not write this change to the disk. It applies now, but a power cut can undo it. Check the disk that holds Tofu's data.",
      });
      return Response.json(response, {
        headers: { "content-type": "application/problem+json" },
        status,
      });
    }
  });
