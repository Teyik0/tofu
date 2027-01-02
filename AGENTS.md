# Project rules

The repository is a Bun workspace: `apps/desktop` holds the app and its server, `apps/landing` the static website.

Verify with `bun fix && bun check` and the affected `bun run test <files>`. The test paths are relative to `apps/desktop`.
