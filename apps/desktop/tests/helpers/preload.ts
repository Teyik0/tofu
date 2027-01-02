import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { instance } from "../../src/api/lib/instance";
import { providers } from "../../src/api/lib/providers";
import { defaultTorrentNetwork } from "../../src/api/modules/torrents/helpers/network-model";

const [, , testPort, directory] = process.argv;
if (!directory) {
  throw new Error("Application fixtures require a temporary directory");
}
mkdirSync(join(directory, "state"), { recursive: true });
Object.assign(instance, {
  dataDir: join(directory, "state"),
  defaultDownloadPath: join(directory, "downloads"),
  desktop: process.env.TOFU_TEST_DESKTOP === "1",
  logDirectory: join(directory, "state", "logs"),
  port: Number(testPort),
});
Object.assign(defaultTorrentNetwork, { dht: false, lsd: false, natPmp: false, natUpnp: false });

// Loaded only by test subprocesses. Windows uses this file to request graceful shutdown.
const shutdownPath = process.env.TOFU_TEST_SHUTDOWN;
if (shutdownPath) {
  const timer = setInterval(() => {
    if (existsSync(shutdownPath) && process.listenerCount("SIGTERM") > 0) {
      clearInterval(timer);
      process.emit("SIGTERM");
    }
  }, 50);
  timer.unref();
}

// A stalled startup prints these marks only while its JavaScript thread still runs.
for (const seconds of [5, 10, 15]) {
  setTimeout(() => console.error(`tofu-test: alive after ${seconds} s`), seconds * 1000).unref();
}

// Point provider endpoints at the local HTTP fixture without replacing application services.
const provider = process.env.TOFU_TEST_PROVIDER;
if (provider) {
  Object.assign(providers, {
    aniList: new URL("/anilist", provider).href,
    aniListToken: new URL("/anilist", provider).href,
    aniZip: new URL("/anime-mapping", provider).href,
    c411: new URL("/c411", provider).href,
    gitHub: new URL("/github", provider).href,
    gitHubAssetOrigins: [new URL(provider).origin],
    nyaa: new URL("/nyaa", provider).href,
    postHog: new URL("/posthog", provider).href,
    tsundere: new URL("/tsundere", provider).href,
    v3x: new URL("/v3x", provider).href,
  });
}
