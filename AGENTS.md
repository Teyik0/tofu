# Project rules

These rules apply throughout the repository, to both new files and changes to existing code.
Always use ponytail skills when starting a feature.

## Forms

- Every form must use Formisch (`@formisch/react`) for field state, validation, and submission. Do not manage form fields with standalone React state or use raw `<form>` submission handlers.
- Use `useForm`, `useField`, and Formisch's `Form` component with Valibot schemas. Reuse existing schemas where applicable.

## No useEffect or useLayoutEffect

- Banned: never import or call `useEffect` or `useLayoutEffect` from React, in new or existing code. Migrate existing call sites away from it; do not add new ones.
- Do not hide the banned hook behind a custom hook, wrapper, or helper that merely forwards either banned hook. The replacement must be the real pattern for the job.
- Prefer, in order of fit:
  - Derive state during render (computed values, `useMemo`) instead of synchronizing state after render.
  - Handle the work in the event that causes it (a click, a submit, a callback prop) instead of reacting to a change after the fact.
  - `useEffectEvent` for event-like reads that must see fresh props and state without re-running.
  - Ref callbacks with their cleanup functions (React 19) for mount/unmount work, DOM setup, and teardown.
  - `useSyncExternalStore` for subscriptions to external sources.
  - Timers and intervals scheduled in a ref callback, with the id held in a ref and teardown in the ref cleanup.
- Do not change runtime behavior to make a banned hook easier to remove; the migrated code must keep the same behavior.

## Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md`
**completely**, and follow the links in the file when required.

If you need to learn more about particular Effect apis and concepts that the
guide doesn't cover, search through the source code in `node_modules/effect/src`.

## Application service pattern

- Declare injectable application services as classes extending `Context.Service<Self, Contract>()("tofu/domain")`. Keep the contract inline and its operations readonly. The class identifies the service; its implementation is an object, not a mutable service class.
- Construct implementations with a module-local `const make = Effect.gen(...)` and export a `Layer.effect(Service, make)` beside the service. Resolve service dependencies with `yield*` during construction; compose their layers in `src/api/lib/services-layer.ts`.
- Use named `Effect.fn("Service.operation")` operations for asynchronous workflows. Compose Effects directly inside services; execute them at HTTP, CLI, worker, or native callback boundaries. Keep synchronous projections and transaction callbacks synchronous where their callers require it.
- Infer downstream service types from `Service["Service"]` and result types from the operation. Keep explicit input schemas and contracts independent when deriving them from the service would create a recursive service definition.
- Own resources and background work in the service's scope. Attach cleanup when acquiring resources and preserve operation reservations and shared in-flight work before the first asynchronous boundary.
- Read mutable service state through operations. Do not expose mutable getters through Elysia decorators: composition can copy their current values instead of preserving the getters.
- Native SDK objects, transport adapters, data objects, and local resource types may remain classes. Do not duplicate their APIs with parallel service interfaces.
- Put `export class <Service> extends Context.Service` right after the imports, before `make` and any helper (`lint/service-first.grit`).

## API module layout

- A module root in `src/api/modules/<module>/` holds only `index.ts` (routes), `service.ts`, `plugin.ts`, `model.ts` and `errors.ts` (`lint/module-layout.grit`).
- Other files live in a subfolder: `services/` for additional Effect services, `routes/` for additional Elysia route plugins, `helpers/` for the rest. A module with a single service keeps it in `service.ts`.

## Async syntax

- Use `async` / `await` for all promise sequencing. Never use `.then()`.
- Never use promise `.catch()` or `.finally()` chains.
- Preserve concurrency explicitly: reserve operation queues before the first `await`, and use `await Promise.all(...)` or `await Promise.allSettled(...)` for independent work.

## Effect in services; no JavaScript try/catch

- Do not use JavaScript `try` / `catch` / `finally` blocks in backend services or their API adapters. Use Effect for service construction, scoped resource ownership, and failures at external I/O, native SDK, worker, or process boundaries.
- Expected API failures remain typed `problem(...)` or `status(...)` results and must be propagated directly. Do not turn a returned API failure into a rejected promise or erase its inferred status/body type.
- Keep Effect in the service layer. Elysia owns routes and HTTP composition; do not convert the server entry point or route declarations into Effect programs.
- Use `Effect.try` / `Effect.tryPromise` at the concrete external boundary. Do not wrap an entire business workflow just to reproduce a removed catch, return a default, or hide a broken invariant. Background-task boundaries must report otherwise unobserved failures.
- Register cleanup when acquiring a resource, using `Effect.acquireRelease` / scoped finalizers for service lifetimes and `using`, `await using`, or disposable stacks for local reservations and listeners.
- Never move exception handling into a helper, factory, class, or proxy merely to hide it. Every failure conversion must have a concrete boundary that can be explained from its call site.

## Returned API errors

- Never throw errors to express API failures. Return Elysia's typed `problem(...)` or `status(...)` responses so Elysia and Eden can infer the failure status and body.
- Apply this rule to route handlers and the services and processing functions they call. Propagate returned failures explicitly through every caller; never discard a failure and return a success response.
- Preserve inferred return types and literal status codes. Do not widen failure results into `unknown`, `Response`, or a generic status type at the API boundary.
- Worker transport must preserve returned failures and reconstruct Elysia status responses in the receiving process; do not turn returned API failures into rejected promises.
- Unexpected runtime exceptions still require resource cleanup and diagnostics; thrown exceptions do not establish a typed API error contract.
- This rule concerns producing API responses. Route loaders must still throw received Eden errors and use Furin's `notFound()` as required below.
- Reference: https://elysiajs.com/essential/handler#status

## No function wrappers

- Never create a function that simply wraps a call, a configuration object, or a construction chain. Write that code directly where it is used.
- Do not move this indirection into a helper, a factory, a class, or a proxy. Renaming a wrapper does not make it acceptable.
- Do not extract code merely to give it a name or avoid repeating a few lines. Prefer direct code.
- Functions that perform actual processing are allowed; function wrappers are prohibited.

Prohibited:

```ts
export function createSync(db: TofuDatabase) {
  return {
    adapter: drizzleSyncAdapter({ db, namespace: "tofu" }),
    principal: () => "local",
  };
}

const sync = createSync(db);
```

Required, directly where the database is available:

```ts
const sync = {
  adapter: drizzleSyncAdapter({ db, namespace: "tofu" }),
  principal: () => "local",
};
```

## Elysia plugins

- Always declare plugins directly as constants using `new Elysia()` and chain their configuration.
- Never create plugin or application factories: no `createApi`, `createDashboardApi`, `createServer`, or equivalents under other names.
- Do not wrap a plugin declaration in a function to inject its configuration.
- Keep direct exports and infer types from the constants.

```ts
export const plugin = new Elysia({ name: "tofu-plugin" })
  .use(contextPlugin)
  .get("/example", handler);

export type Plugin = typeof plugin;
```

## Elysia application composition

- `api/index.ts` declares the API plugin as `apiPlugin` and composes API routes inside `.group("/api", ...)`.
- Keep desktop host initialization, network admission and lifecycle hooks on the root application in `server.ts`, before route plugins install wrappers.
- The server-side Eden client dispatches directly to `apiPlugin`; network requests enter through the root application and its desktop network guards. Do not add another HTTP listener or custom client transport.
- Preserve inferred API types from the route plugins. Initialize dependencies and mount routes before listening.

## Logging with evlog wide events

- Every API request produces one wide event, owned by `loggerPlugin` in `src/api/lib/logger.plugin.ts`. It sets the level from the response status (4xx `warn`, 5xx `error`, 499 for clients that close an event stream) and records returned `problem(...)` bodies; do not log them again.
- Route plugins that log `.use(loggerPlugin)` and write to the typed `log` from the handler context. Do not mount `loggerPlugin` on `apiPlugin`; Elysia deduplicates it across route plugins. The first route plugin in the `/api` group must use it so its global hooks precede every API route.
- Service code that can run during an API request logs with `logOperation(level, fields)`. Inside an in-flight request it appends `{ level, ...fields }` to the request event's `operations` list without changing the request level; otherwise it emits a separate wide event. Never write service fields directly onto the request event.
- Work that never runs inside a request creates its own wide event with `createLogger(...)`, sets its level, and calls `emit()`: startup and shutdown hooks, scheduled polls, timers and file watchers created at startup, native engine listeners, fibers forked from a request, and work deferred after the response.
- Never use evlog's `log.info`, `log.warn` or `log.error` for application events, and never call `useLogger()` outside the logger plugin.

## No interfaces that mirror implementations

- Never introduce an interface that merely copies a class's public methods or properties. Use the class's instance type directly.
- Infer function and method result types with `ReturnType<typeof functionOrMethod>`, using `Awaited` for asynchronous results, instead of maintaining duplicate result interfaces.
- Do not create large service or port interfaces solely to wrap an existing implementation's type.
- Interfaces for inputs, options, and configuration are allowed.

Prohibited:

```ts
interface TorrentEnginePort {
  pause(id: string): Promise<{ ok: boolean }>;
  resume(id: string): Promise<{ ok: boolean }>;
  close(): Promise<void>;
}

let engine: TorrentEnginePort | null = null;
```

Use the class directly:

```ts
let engine: TorrentEngine | null = null;
```

Or infer the result of its initialization method:

```ts
type Engine = Awaited<ReturnType<typeof TorrentEngine.open>>;

let engine: Engine | null = null;
```

Input interfaces remain valid:

```ts
interface TorrentEngineOptions {
  dataDir: string;
  downloadPath: string;
}
```

## Dependency patches

- Do not create, modify, or apply patches to any third-party library or dependency without the user's explicit prior approval. This includes direct edits in `node_modules`, patch files, patched vendored sources or package archives, and forks used to bypass this rule.
- Consider a dependency patch only when absolutely necessary. Explain why it is required, which dependency is affected, and the exact proposed changes, then request and wait for the user's explicit approval before making or applying the patch. Authorization to fix a bug or implement a feature does not authorize patching dependencies.

## Isomorphic Eden client: mandatory and protected

- Never modify `src/lib/client.ts` unless the user explicitly requests a change to that file. Architecture, startup, AOT, and desktop fixes do not authorize changing it.
- The server branch must remain `treaty(apiPlugin).use(furinSync).api`, with direct in-process Eden dispatch and no network request. The separate root application handles network admission; direct server-side dispatch to the API plugin is intentional.
- The browser branch must use `treaty<Api>(window.location.origin, { fetch: { cache: "no-store", credentials: "include" } }).use(furinSync).api`.
- Never add a custom `fetcher`, manual `app.handle()` dispatch, an internal HTTP origin, request-scoped `AsyncLocalStorage`, or cookie/origin/header forwarding for this client.

Required implementation:

```ts
import { treaty } from "@elysia/eden";
import { createIsomorphicFn } from "@teyik0/furin";
import { furinSync } from "@teyik0/furin/client";

import { type Api, apiPlugin } from "@/api";

export const api = createIsomorphicFn()
  .server(() => treaty(apiPlugin).use(furinSync).api)
  .client(
    () =>
      treaty<Api>(window.location.origin, {
        fetch: { cache: "no-store", credentials: "include" },
      }).use(furinSync).api,
  )();
```

## Route loaders and the Eden client

- All route loaders must use the shared isomorphic Eden client from `src/lib/client.ts` directly for API reads.
- Destructure `{ data, error }` from each Eden response. Check `error` in the loader and throw the original error when present before using or returning `data`.
- When a missing resource should render a 404 page, check `error.status === 404` directly and call Furin's `notFound()` inside the loader. Throw the original error for other statuses.
- Never wrap Eden reads in helpers, service functions, or generic response-unwrapping functions. Call the typed endpoint directly.
- Never introduce wrappers to read, extract, normalize, classify, or rethrow the typed client's errors. Handle the typed error directly where the request is made.
- Apply the same direct error handling to each response when a loader performs multiple or deferred reads.

Required pattern:

```ts
import { defineRootRoute } from "@teyik0/furin";

import { api } from "../lib/client";

export const route = defineRootRoute()
  .config({ mode: "ssr" })
  .loader(async () => {
    const { data, error } = await api.state.get.live({
      query: { detail: "false" },
    });
    if (error) {
      throw error;
    }
    return { dashboard: data };
  });
```

For a resource that should render a 404 page:

```ts
const { data, error } = await api.torrents({ id: params.id }).get.live();
if (error) {
  if (error.status === 404) {
    notFound({ message: "This torrent does not exist" });
  }
  throw error;
}
return { torrent: data };
```

## Startup

- Required dependencies must be initialized and validated before the server starts listening or the interface opens.
- Initialization failures must prevent the application from opening and release resources that have already been initialized.
- Do not work around startup order with a deferred adapter or a wrapper that waits for dependencies on every call. Resolve the initialization order directly.

## English throughout the repository

- Use English for all project-authored content throughout the repository, including documentation, agent instructions, comments, identifiers, UI text, accessibility labels, errors, logs, scripts, tests, and configuration descriptions.
- Translate existing non-English project-authored content into English when editing it. Write all new content in English.
- Preserve proper names, external API contracts, user-provided data, and third-party content as required for correctness. Do not translate machine-readable values whose meaning depends on their exact spelling.

## Development verification

- Use `.agents/skills/tofu-verify/SKILL.md` to verify code changes.
- Run `bun fix && bun check` before handing off code changes.
- Behavior changes require focused integration verification.
- Run the full build for changes affecting packaging, native integration, startup, or the build pipeline.
- Report the commands actually run, their results, and unverified behavior.
- To launch and test the app, run `bun run dev --web` (web only, `http://localhost:3000`) unless the change needs the desktop app. It starts much faster than the full desktop dev session.

## Integration tests

- Tests verify product requirements and production behavior; they must not drive runtime architecture or unrelated code changes.
- Never change runtime behavior, logging, configuration, startup, or public contracts solely to make a test pass. Fix incorrect test assumptions, setup, or fixtures in the test layer instead.
- If a test exposes a genuine production defect outside the requested scope, report it and obtain explicit approval before changing runtime code. Do not disable or weaken assertions to hide the defect.
- Keep only essential integration scenarios. Exercise API behavior through typed Eden endpoints with real application services; do not add function unit tests, component snapshots, SDK comparison tests, or tests of framework internals.
- Test torrent transfers and lifecycle behavior with real zigtorrent peers (`tests/helpers/peer.ts`) in temporary directories. Simulate external providers only at their HTTP or native SDK boundaries.
- Put shared fixtures, resource cleanup, and assertion helpers in `tests/helpers/`. Keep endpoint calls visible in the tests rather than wrapping them in request helpers.
- Keep AniList tests in `tests/anilist/` and omit redundant `anilist-` filename prefixes.
- Keep test-only exports, configuration, branches, adapters, and dependency injection out of runtime code. Simulate external dependencies only at the existing HTTP or native SDK boundaries.
