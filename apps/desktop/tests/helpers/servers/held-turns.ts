import { existsSync } from "node:fs";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";
import { NativeTorrent } from "../../../src/api/modules/torrents/helpers/native";

const held = join(instance.dataDir, "held-turns");

NativeTorrent.prototype.refresh = new Proxy(NativeTorrent.prototype.refresh, {
  apply(target, torrent: NativeTorrent, args: []) {
    const { complete, inTurn, verify } = torrent.options;
    const startCheck = complete && inTurn && !(verify || torrent.ready);
    return startCheck && existsSync(held)
      ? Promise.resolve()
      : Reflect.apply(target, torrent, args);
  },
});
