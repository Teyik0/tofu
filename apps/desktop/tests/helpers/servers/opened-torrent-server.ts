import { Effect } from "effect";

import { servicesRuntime } from "../../../src/api/lib/services-runtime";
import { Openings } from "../../../src/api/modules/desktop/service";

const openings = await servicesRuntime.runPromise(Openings);

process.on("message", async (message: { accept: string } | { stage: string }) => {
  if ("stage" in message) {
    const opened = await Effect.runPromise(openings.stage(message.stage));
    process.send?.("infoHash" in opened ? opened.id : "refused");
    return;
  }
  const options = { destinationId: "default", paused: true };
  const added = await Effect.runPromise(openings.accept(message.accept, options));
  process.send?.("response" in added ? "refused" : "added");
});

await import("./migrated-server");
