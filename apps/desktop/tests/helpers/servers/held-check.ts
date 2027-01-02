import { existsSync } from "node:fs";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";
import { NativeTorrent } from "../../../src/api/modules/torrents/helpers/native";

const held = join(instance.dataDir, "held-check");
const moving = join(instance.dataDir, "moving-check");
const starting = join(instance.dataDir, "held-start");
const everything = join(instance.dataDir, "held-refresh");

NativeTorrent.prototype.refresh = new Proxy(NativeTorrent.prototype.refresh, {
  apply(target, torrent: NativeTorrent, args: []) {
    if (existsSync(everything)) {
      return Promise.resolve();
    }
    if (!(torrent.verifying ? existsSync(held) : !torrent.ready && existsSync(starting))) {
      return Reflect.apply(target, torrent, args);
    }
    if (existsSync(moving)) {
      torrent.progress = (torrent.progress + 0.001) % 1;
      torrent.emit("verified");
    }
    return Promise.resolve();
  },
});

globalThis.setInterval = new Proxy(globalThis.setInterval, {
  apply: (target, receiver, [callback, delay, ...args]) =>
    Reflect.apply(target, receiver, [callback, delay === 500 ? 10 : delay, ...args]),
});
