import { existsSync } from "node:fs";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";
import { NativeClient } from "../../../src/api/modules/torrents/helpers/native";

NativeClient.prototype.remove = new Proxy(NativeClient.prototype.remove, {
  apply(target, client, args) {
    if (existsSync(join(instance.dataDir, "crash-removal"))) {
      process.exit(0);
    }
    return Reflect.apply(target, client, args);
  },
});
