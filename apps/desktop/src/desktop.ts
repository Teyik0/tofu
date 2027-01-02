// biome-ignore-all lint/suspicious/useAwait: Native commands are asynchronous because they cross the development channel.
import { dirname, join } from "node:path";

import { defineNative, getDesktopDevelopment, getDesktopHost } from "@teyik0/furin-electrobun/host";
import { ApplicationMenu, Tray, Updater, Utils } from "electrobun/main";
import { ElysiaStatus } from "elysia";

import { setDefaultTorrentApp } from "./api/modules/desktop/helpers/associations";
import { discoverLocalServers } from "./native/discovery";
import {
  closeServerWindow,
  forgetServerWindow,
  openConnections,
  openServerWindow,
  openServerWindows,
  showServerWindow,
  takeAniListAuthorization,
} from "./native/host";

// Commands Elysia calls through `desktop.native`; arguments and results are plain data.
export default defineNative({
  // Elysia must not bundle a second SDK: the host installs through this Updater's state.
  checkForUpdate: Updater.checkForUpdate,
  closeServerWindow,
  discoverLocalServers,
  downloadUpdate: Updater.downloadUpdate,
  forgetServerWindow,
  notify: async (title: string, body: string) => {
    Utils.showNotification({ body, title });
  },
  openConnections,
  openExternal: async (url: string) => Utils.openExternal(url),
  openFileDialog: (options: Parameters<typeof Utils.openFileDialog>[0]) =>
    Utils.openFileDialog(options),
  openPath: async (path: string) => Utils.openPath(path),
  openServerWindow,
  openServerWindows,
  showItemInFolder: async (path: string) => {
    Utils.showItemInFolder(path);
  },
  showMessageBox: (options: Parameters<typeof Utils.showMessageBox>[0]) =>
    Utils.showMessageBox(options),
  showServerWindow,
  takeAniListAuthorization,
  updateInfo: async () => Updater.updateInfo(),
});

const development = await getDesktopDevelopment();
const identity = await Updater.getLocalInfo();
const items = [
  { action: "open", label: "Open Tofu", type: "normal" as const },
  { action: "servers", label: "Servers…", type: "normal" as const },
  { action: "browser", label: "Open in browser", type: "normal" as const },
  { type: "divider" as const },
  { action: "updates", label: "Check for updates", type: "normal" as const },
  { type: "divider" as const },
  { action: "quit", label: "Quit Tofu", type: "normal" as const },
];

const mac = process.platform === "darwin";
if (mac) {
  ApplicationMenu.setApplicationMenu([
    {
      label: identity.name,
      submenu: [
        { label: `About ${identity.name}`, role: "about" },
        ...(identity.channel === "stable"
          ? [{ action: "associations", label: "Set as default torrent app" }]
          : []),
        { accelerator: "CmdOrCtrl+Shift+S", action: "servers", label: "Servers…" },
        ...items.filter((item) => item.action !== "servers" && item.action !== "quit"),
        { accelerator: "CmdOrCtrl+Q", action: "quit", label: "Quit Tofu" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
  ]);
}

// Native callbacks run outside HTTP and must observe their own failures.
async function dispatch(event: unknown) {
  if (
    !event ||
    typeof event !== "object" ||
    !("data" in event) ||
    !event.data ||
    typeof event.data !== "object" ||
    !("action" in event.data)
  ) {
    return;
  }
  try {
    const desktop = getDesktopHost();
    if (!desktop) {
      return;
    }
    switch (event.data.action) {
      case "open":
      case "updates":
        desktop.open();
        break;
      case "servers":
        await openConnections();
        break;
      case "browser":
        desktop.browser.open("/");
        break;
      case "quit":
        await desktop.quit();
        break;
      case "associations": {
        const result = await setDefaultTorrentApp(
          identity.channel === "stable" ? "release" : "dev",
          desktop,
        );
        await Utils.showMessageBox({
          detail:
            result instanceof ElysiaStatus
              ? result.response.detail
              : "Tofu will open .torrent files and magnet links.",
          message:
            result instanceof ElysiaStatus
              ? "Unable to change default torrent app"
              : "Tofu is your default torrent app",
          title: identity.name,
          type: result instanceof ElysiaStatus ? "error" : "info",
        });
        break;
      }
      default:
        break;
    }
  } catch (error) {
    await Utils.showMessageBox({
      detail: error instanceof Error ? error.message : "Unexpected error",
      message: "Unable to complete this action",
      title: identity.name,
      type: "error",
    });
  }
}

ApplicationMenu.on("application-menu-clicked", dispatch);
const windows = process.platform === "win32";
const icon = windows
  ? { packaged: "tray-icon.ico", source: "favicon.ico" }
  : { packaged: "tray-icon.png", source: "icon.png" };
const image = development
  ? join(development.root, "public", mac ? "tray-template.png" : icon.source)
  : join(dirname(Bun.main), mac ? "tray-template.png" : icon.packaged);
const tray = new Tray({
  height: 18,
  image,
  template: mac,
  title: windows ? identity.name : "",
  width: 18,
});
if (windows) {
  tray.on("tray-clicked", () => {
    const desktop = getDesktopHost();
    if (desktop?.snapshot().phase !== "ready") {
      return;
    }
    if (desktop.window?.isMinimized()) {
      desktop.window.unminimize();
    }
    dispatch({ data: { action: "open" } });
  });
} else {
  tray.setMenu(items);
  tray.on("tray-clicked", dispatch);
}
