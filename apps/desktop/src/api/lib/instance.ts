import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const homeDir = homedir();
const development = process.env.TOFU_PROFILE
  ? process.env.TOFU_PROFILE === "dev"
  : process.env.NODE_ENV !== "production";
const stateRoot = getStateRoot();
const dataDir = resolve(
  process.env.FURIN_APP_DATA_DIR ?? join(stateRoot, development ? "Tofu-dev" : "Tofu"),
);

function getStateRoot() {
  if (process.platform === "win32") {
    return process.env.APPDATA ?? join(homeDir, "AppData/Roaming");
  }
  if (process.platform === "darwin") {
    return join(homeDir, "Library/Application Support");
  }
  if (process.env.XDG_DATA_HOME && isAbsolute(process.env.XDG_DATA_HOME)) {
    return process.env.XDG_DATA_HOME;
  }
  return join(homeDir, ".local/share");
}

function getListenPort() {
  const port = Number(process.env.TOFU_LISTEN_PORT || 0);
  if (!(Number.isInteger(port) && port >= 0 && port <= 65_535)) {
    throw new Error("TOFU_LISTEN_PORT must be a port number between 0 and 65535");
  }
  return port;
}

const container = process.env.TOFU_CONTAINER === "1";

function getPublicOrigin() {
  const value = container ? process.env.TOFU_PUBLIC_URL?.trim() : undefined;
  if (!value) {
    return null;
  }
  const url = URL.parse(value);
  if (!(url && ["http:", "https:"].includes(url.protocol) && url.href === `${url.origin}/`)) {
    throw new Error(
      "TOFU_PUBLIC_URL must be an address without a path, such as https://tofu.example.com",
    );
  }
  return url.origin;
}

export const instance = {
  container,
  dataDir,
  defaultDownloadPath: resolve(process.env.TOFU_DOWNLOAD_DIR || join(homeDir, "Downloads", "Tofu")),
  defaultListenPort: getListenPort(),
  desktop: Boolean(process.env.FURIN_APP_DATA_DIR),
  identifier: development ? "app.tofu.torrents.dev" : "app.tofu.torrents",
  logDirectory: join(dataDir, "logs"),
  name: development ? "Tofu Dev" : "Tofu",
  pairAgain: process.env.TOFU_PAIR === "1",
  port: development ? 3030 : 3031,
  profile: development ? "dev" : "release",
  publicOrigin: getPublicOrigin(),
} as const;

export type InstanceProfile = typeof instance.profile;
