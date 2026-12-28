import { existsSync } from "node:fs";
import { join } from "node:path";

import { instance } from "../../../src/api/lib/instance";
import { NativeTorrent } from "../../../src/api/modules/torrents/helpers/native";

const held = join(instance.dataDir, "held-check");
const moving = join(instance.dataDir, "moving-check");

NativeTorrent.prototype.refresh = new Proxy(NativeTorrent.prototype.refresh, {
  apply(target, torrent: NativeTorrent, args: []) {
    // biome-ignore lint/suspicious/noUnnecessaryConditions: The engine changes this field after construction.
    if (!(torrent.verifying && existsSync(held))) {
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
