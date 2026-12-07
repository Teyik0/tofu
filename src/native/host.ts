// biome-ignore-all lint/suspicious/useAwait: Native commands are asynchronous because they cross the development channel.
import { getDesktopHost } from "@teyik0/furin-electrobun/host";
import { Option, Schema } from "effect";
import Electrobun, { BrowserView, BrowserWindow, Session, Utils } from "electrobun/main";

// Server windows and their sessions are native objects; the backend owns catalog and credentials.
const windows = new Map<
  string,
  {
    window: InstanceType<typeof BrowserWindow>;
    view: InstanceType<typeof BrowserView>;
    path: string;
  }
>();
const pendingOAuth = new Map<
  string,
  { serverId: string; deviceId: string; origin: string; expiresAt: number }
>();

function eventURL(event: unknown) {
  if (
    !event ||
    typeof event !== "object" ||
    !("data" in event) ||
    !event.data ||
    typeof event.data !== "object" ||
    !("detail" in event.data)
  ) {
    return null;
  }
  const { detail } = event.data;
  let value: unknown = detail;
  if (typeof detail === "string" && detail.startsWith("{")) {
    const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(detail);
    if (Option.isNone(parsed)) {
      return null;
    }
    ({ value } = parsed);
  }
  let address: unknown = value;
  if (value && typeof value === "object" && "url" in value) {
    address = value.url;
  }
  return typeof address === "string" ? URL.parse(address) : null;
}

/** Shows an open server window; false when none is open. */
export async function showServerWindow(serverId: string) {
  const existing = windows.get(serverId);
  if (!existing) {
    return false;
  }
  existing.window.show();
  existing.window.activate();
  return true;
}

/** Installs the server's window session in its partition, then opens its window. */
export async function openServerWindow(input: {
  serverId: string;
  deviceId: string;
  name: string;
  origin: string;
  path: string;
  session: { cookie: string; value: string; expiresAt: number };
}) {
  const { origin, serverId } = input;
  const partition = `persist:srv-${serverId}-${input.deviceId}`;
  const session = Session.fromPartition(partition);
  if (
    !session.cookies.set({
      domain: new URL(origin).hostname,
      expirationDate: input.session.expiresAt / 1000,
      httpOnly: true,
      name: input.session.cookie,
      path: "/",
      sameSite: "strict",
      secure: origin.startsWith("https:"),
      value: input.session.value,
    })
  ) {
    throw new Error("The native cookie store could not install this window session");
  }
  const installed = session.cookies
    .get({ name: input.session.cookie })
    .find((item) => item.value === input.session.value);
  if (!(
    installed?.httpOnly &&
    installed.secure === origin.startsWith("https:") &&
    installed.domain === new URL(origin).hostname &&
    installed.path === "/" &&
    installed.sameSite?.toLowerCase() === "strict"
  )) {
    session.cookies.remove(origin, input.session.cookie);
    throw new Error(
      "This native SDK cannot protect window cookies (HttpOnly, host-only, Secure and SameSite). Use a browser with its own invitation until the SDK is fixed.",
    );
  }
  const window = new BrowserWindow({
    allowedProtocols: { appData: false, views: false },
    frame: { height: 940, width: 1400 },
    navigationRules: JSON.stringify(["^*"]),
    sandbox: true,
    title: `${input.name} · Tofu`,
    url: "about:blank",
  });
  const view = new BrowserView({
    allowedProtocols: { appData: false, views: false },
    autoResize: true,
    frame: { height: 940, width: 1400, x: 0, y: 0 },
    navigationRules: JSON.stringify(["^*", `${origin}/*`]),
    partition,
    sandbox: true,
    url: `${origin}${input.path}`,
    windowId: window.id,
  });
  const newWindowEvent = `new-window-open-${view.id}`;
  const external = (event: unknown) => {
    const target = eventURL(event);
    if (
      target?.origin === origin &&
      !target.pathname.startsWith("/api/") &&
      !target.pathname.startsWith("/auth/")
    ) {
      const current = windows.get(serverId);
      if (current?.view === view) {
        current.path = `${target.pathname}${target.search}`;
      }
    }
    if (
      target?.origin !== "https://anilist.co" ||
      target.pathname !== "/api/v2/oauth/authorize" ||
      !target.searchParams.get("state")
    ) {
      return;
    }
    const openAuthorization = async () => {
      const choice = await Utils.showMessageBox({
        buttons: ["Cancel", "Open AniList"],
        cancelId: 0,
        defaultId: 0,
        detail:
          "The account is saved on this server. This does not connect another server's AniList account.",
        message: `Open AniList sign-in for ${input.name}?`,
        title: "Connect AniList",
        type: "question",
      });
      if (choice.response !== 1) {
        return;
      }
      const state = target.searchParams.get("state");
      if (state) {
        pendingOAuth.set(state, {
          deviceId: input.deviceId,
          expiresAt: Date.now() + 600_000,
          origin,
          serverId,
        });
      }
      Utils.openExternal(target.href);
    };
    void openAuthorization();
  };
  Electrobun.events.on(newWindowEvent, external);
  view.on("will-navigate", external);
  window.on("close", () => {
    Electrobun.events.off(newWindowEvent, external);
    view.remove();
    if (windows.get(serverId)?.window === window) {
      windows.delete(serverId);
    }
  });
  windows.set(serverId, { path: input.path, view, window });
}

/** Closes a server window and returns the page it showed. */
export async function closeServerWindow(serverId: string) {
  const current = windows.get(serverId);
  current?.window.close();
  windows.delete(serverId);
  return current?.path ?? null;
}

export async function openServerWindows() {
  return [...windows.keys()];
}

/** Closes the server window and erases its session partition. */
export async function forgetServerWindow(serverId: string, deviceId: string) {
  windows.get(serverId)?.window.close();
  const session = Session.fromPartition(`persist:srv-${serverId}-${deviceId}`);
  session.clearStorageData("all");
  session.cookies.clear();
}

/** Consumes the AniList sign-in a server window started for this OAuth state. */
export async function takeAniListAuthorization(state: string) {
  const pending = pendingOAuth.get(state);
  pendingOAuth.delete(state);
  return pending ?? null;
}

/** Shows Settings › Connections in the main window; there is no separate connections window. */
export async function openConnections(invitation?: string) {
  const desktop = getDesktopHost();
  if (!desktop) {
    return;
  }
  const { webview } = desktop.open();
  if (!webview.url) {
    return;
  }
  const fragment = invitation ? `#${new URLSearchParams({ invitation })}` : "";
  webview.loadURL(new URL(`/settings/connections${fragment}`, webview.url).href);
}
