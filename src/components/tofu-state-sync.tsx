import { useRouter } from "@teyik0/furin/link";
import { createSyncClient } from "@teyik0/furin/sync/client";
import { useAtomValue, useSetAtom } from "jotai";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";

import type { LibraryState } from "../api/modules/torrents/helpers/projection";
import type { ThemePreference } from "../api/modules/torrents/helpers/settings-model";
import { api } from "../lib/client";
import { destinationFromPath, selectedTorrentId } from "../lib/navigation";
import { torrentReplica } from "../lib/torrent-replica";
import {
  anilistBackPathAtom,
  anilistHasUpdatesAtom,
  anilistNotificationRevisionAtom,
  connectionAtom,
  dashboardAtom,
  sessionAtom,
  themeAtom,
  themeStorageKey,
} from "../state/workspace";

const THEMES = new Set<string>(["system", "light", "dark"]);

/** Snapshot of subscriptions whose events update atoms instead of component state. */
const neverChanged = () => 0;

/**
 * The single owner of this workspace's connection to its server: it confirms the session,
 * follows Furin live queries. Views only read its atoms.
 */
export function TofuStateSync({ dashboard, path }: { dashboard: LibraryState; path: string }) {
  const authorization = useRef<string | null>(null);
  const [replica] = useState(torrentReplica);
  const theme = useAtomValue(themeAtom);
  const setTheme = useSetAtom(themeAtom);
  const setAniListBackPath = useSetAtom(anilistBackPathAtom);
  const setAniListHasUpdates = useSetAtom(anilistHasUpdatesAtom);
  const setAniListNotificationRevision = useSetAtom(anilistNotificationRevisionAtom);
  const administer = useAtomValue(sessionAtom)?.capabilities.administer === true;
  const setDashboard = useSetAtom(dashboardAtom);
  const setSession = useSetAtom(sessionAtom);
  const setConnection = useSetAtom(connectionAtom);
  const live = useAtomValue(dashboardAtom) ?? { ...dashboard, detailHost: null, host: null };
  const { currentPattern, search } = useRouter();
  const serverId = dashboard.server.id;
  const inAniList = path === "/anilist" || path === "/anilist/notifications";
  const destination = destinationFromPath(path, serverId);
  const serverTheme = dashboard.appearance.theme;
  // Library pages show the detail of this torrent; snapshots carry it to keep the pane live.
  const selected =
    currentPattern === "/" ||
    (currentPattern === "/thread/:serverId/:threadId" && destination !== null)
      ? selectedTorrentId(
          live.torrents,
          destination,
          typeof search.torrent === "string" ? search.torrent : undefined,
        )
      : null;

  const attachThemeRestore = useCallback(
    (element: HTMLDivElement | null) => {
      if (element) {
        const stored = window.localStorage.getItem(themeStorageKey(serverId));
        setTheme(stored && THEMES.has(stored) ? (stored as ThemePreference) : serverTheme);
      }
    },
    [serverId, serverTheme, setTheme],
  );

  const attachDashboardSeed = useCallback(
    (element: HTMLDivElement | null) => {
      // Fresh loader data replaces the shared library until the live query completes.
      if (element) {
        const torrents = replica.apply(dashboard);
        setDashboard((current) => ({
          ...dashboard,
          detailHost: current?.detailHost ?? null,
          host: current?.host ?? null,
          torrents,
        }));
      }
    },
    [dashboard, replica, setDashboard],
  );

  const attachSessionConfirm = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) {
        return;
      }
      // A pending invitation kept by /pair for reloads is never needed once the library opens.
      try {
        window.sessionStorage.removeItem("tofu-invitation");
      } catch {
        // Storage is unavailable, so the pairing page kept nothing.
      }
      const controller = new AbortController();
      const confirmSession = async () => {
        try {
          const { data, error } = await api.session.get({
            fetch: { signal: controller.signal },
          });
          if (!(controller.signal.aborted || error)) {
            setSession((current) => current ?? data);
          }
        } catch {
          // The live connection handles expiration and retries when the server is unavailable.
        }
      };
      void confirmSession();
      return () => controller.abort();
    },
    [setSession],
  );

  // The live connection is external state: Furin events update atoms through these subscriptions.
  const subscribeLive = useCallback(() => {
    const client = createSyncClient({
      createWebSocket: (url) => new WebSocket(url),
      fetch: { cache: "no-store", credentials: "include" },
      headers: () => replica.headers(),
      url: window.location.origin,
    });
    const controller = new AbortController();
    let checkingNotifications = false;
    const checkNotifications = async () => {
      if (!administer || checkingNotifications || controller.signal.aborted) {
        return;
      }
      checkingNotifications = true;
      try {
        await api.anilist.notifications.check.post(undefined, {
          fetch: { signal: controller.signal },
        });
      } catch {
        // The server owns retries; a failed wake-up check leaves the last badge intact.
      } finally {
        checkingNotifications = false;
      }
    };
    const notifications = administer
      ? client.subscribe(api.anilist.notifications.status.get.live(), ({ data, error }) => {
          if (data && !error) {
            setAniListHasUpdates(data.hasUpdates);
            setAniListNotificationRevision(data.revision);
          }
        })
      : null;
    if (!administer) {
      setAniListHasUpdates(false);
      setAniListNotificationRevision(0);
    }
    void checkNotifications();
    let connected = false;
    const connection = client.subscribeConnection(({ status }) => {
      const becameConnected = status === "connected" && !connected;
      connected = status === "connected";
      if (status === "unauthorized") {
        setSession(null);
        setDashboard(null);
        window.location.assign("/signed-out?reason=expired");
      } else if (status !== "closed") {
        setConnection(status === "connected" ? "connected" : "reconnecting");
        if (becameConnected) {
          void checkNotifications();
        }
      }
    });
    let shown: LibraryState | null = null;
    const subscription = client.subscribe(
      api.state.get.live({
        query: { detail: selected ? "true" : "false", selected: selected ?? undefined },
      }),
      ({ data, error }) => {
        if (error || !data?.viewer || data === shown) {
          return;
        }
        shown = data;
        const version = data.viewer.caller.authorizationVersion;
        if (authorization.current !== null && authorization.current !== version) {
          client.close();
          setSession(null);
          setDashboard(null);
          window.location.reload();
          return;
        }
        authorization.current = version;
        setSession(data.viewer);
        setDashboard({ ...data, torrents: replica.apply(data) });
      },
    );
    const reconnect = (event: Event) => {
      if (event.type === "online" || document.visibilityState === "visible") {
        client.reconnect();
        void checkNotifications();
      }
    };
    window.addEventListener("online", reconnect);
    window.addEventListener("focus", checkNotifications);
    document.addEventListener("visibilitychange", reconnect);
    return () => {
      window.removeEventListener("online", reconnect);
      window.removeEventListener("focus", checkNotifications);
      document.removeEventListener("visibilitychange", reconnect);
      subscription();
      controller.abort();
      notifications?.();
      connection();
      client.close();
    };
  }, [
    administer,
    replica,
    selected,
    setAniListHasUpdates,
    setAniListNotificationRevision,
    setConnection,
    setDashboard,
    setSession,
  ]);
  useSyncExternalStore(subscribeLive, neverChanged, neverChanged);

  const attachThemeDataset = useCallback(
    (element: HTMLDivElement | null) => {
      if (element) {
        document.documentElement.dataset.theme = theme;
      }
    },
    [theme],
  );

  const attachBackPaths = useCallback(
    (element: HTMLDivElement | null) => {
      if (element && inAniList) {
        setAniListBackPath(path);
      }
    },
    [path, inAniList, setAniListBackPath],
  );

  const attachAniListBackPathExpiry = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element || inAniList) {
        return;
      }
      const timeout = window.setTimeout(() => setAniListBackPath("/anilist"), 3 * 60_000);
      return () => window.clearTimeout(timeout);
    },
    [inAniList, setAniListBackPath],
  );

  // The anchors host the imperative concerns above: attachment runs the work at commit time,
  // `null` detachment is a no-op, and dependency-driven identity changes replay only one concern.
  return (
    <div aria-hidden="true" hidden>
      <div ref={attachThemeRestore} />
      <div ref={attachDashboardSeed} />
      <div ref={attachSessionConfirm} />
      <div ref={attachThemeDataset} />
      <div ref={attachBackPaths} />
      <div ref={attachAniListBackPathExpiry} />
    </div>
  );
}
