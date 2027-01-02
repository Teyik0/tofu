import type { DesktopContext } from "@teyik0/furin-electrobun/host";
import { Effect } from "effect";
import { problem } from "elysia";

/** Opens a URL in the host's browser; a refusal is returned as a typed problem. */
export async function openExternalUrl(desktop: DesktopContext, url: string, errorMessage: string) {
  const opened = await Effect.runPromise(
    Effect.tryPromise(() => desktop.native.openExternal(url)).pipe(
      Effect.orElseSucceed(() => false),
    ),
  );
  return opened ? null : problem(502, { detail: errorMessage });
}
