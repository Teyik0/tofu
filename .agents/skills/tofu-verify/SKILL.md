---
name: tofu-verify
description: Verify Tofu code changes using its existing Bun integration tests and native build workflows. Use after implementing behavior changes or when investigating a regression.
---

# Verify Tofu changes

Read the root AGENTS.md and the current diff before choosing checks.

Identify the changed behavior, its callers, and the surfaces it reaches:
API, browser, desktop, remote connections, and workers where applicable.

## Static checks

Run:

```sh
bun fix && bun tscheck
```

Keep failures outside the requested scope separate from regressions
introduced by the change. Report both accurately.

## API route consumers

When changing API routes or their callers, check the affected routes for unused
endpoints and redundant alternatives, including methods on the same path.
Use `rg` to search frontend calls, typed Eden clients, native integrations,
server-to-server requests, scripts, tests, and documented URLs. Include raw
HTTP requests and dynamically constructed paths; absence of a frontend call
alone does not establish that a route is unused.

Keep routes with an established purpose, such as native callbacks, streaming,
downloads, health checks, diagnostics, or playback-link revocation. Distinguish
production consumers from test-only coverage; tests alone do not establish a
product need. Report uncertain cases instead of deleting them speculatively.

Within the authorized scope, remove confirmed unused routes and any schemas,
imports, or service operations left without callers. Verify the remaining
consumer flows with focused integration tests and report the removed routes
with their HTTP methods and paths.

## Integration checks

Choose existing scenarios by the behavior affected. Useful entry points:

- Torrent transfers: tests/torrents/transfers.test.ts
- Torrent lifecycle: tests/torrents/lifecycle.test.ts
- Startup and cleanup: tests/lifecycle/
- Remote access and synchronization: tests/remote/
- AniList: tests/anilist/
- Plugins and automation: tests/plugins/
- Updates: tests/updates/

Inspect the relevant tests before selecting files.

Run focused files or directories through the existing package script:

```sh
bun run test tests/torrents/transfers.test.ts
```

This preserves code generation and the repository's test runner settings.

For a reproducible logic bug, demonstrate the failure before the fix
when practical, then rerun the same scenario after it.

Inspect tests/helpers/ before creating fixtures. Follow AGENTS.md's
integration rules; keep test setup out of production code.

When shared fixtures or services change, include the existing scenarios
that consume them.

## Native and startup checks

Run bun run build when packaging, native integration, startup, or build
behavior changes.

Inspect the existing scripts/ workflows before selecting native checks.
Use isolated state and temporary downloads. Do not use the developer's
running application or personal database as a test fixture.

For visual changes, capture the affected interaction in the actual
interface when verification is authorized. Static checks alone do not
prove visual behavior.

## Handoff

Report:

- The behavior verified.
- Commands run and their results.
- Surfaces or scenarios not exercised.
- Any remaining failure and whether it predates the change.

Never describe an unexecuted check as passing.
