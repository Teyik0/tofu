import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import type * as Binding from "../../native/libtorrent/binding";

// libtorrent stays an independent reference peer for integration tests only.
const modulePath = join(import.meta.dir, "../../runtime/tofu-libtorrent.node");
if (!existsSync(modulePath)) {
  throw new Error("The libtorrent test peer is missing. Run bun scripts/build-libtorrent.ts.");
}
export const libtorrent = createRequire(import.meta.url)(modulePath) as typeof Binding;
