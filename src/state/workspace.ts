import { atom, createStore } from "jotai";

import type { Destination } from "../api/modules/destinations/model";
import type { LibraryState, LiveState } from "../api/modules/torrents/projection";
import type { ThemePreference } from "../api/modules/torrents/settings-model";
import type { AutomationSection } from "../components/automation/automation-center";
import type { FormModalKind } from "../components/modals/modal";
import type { api } from "../lib/client";

/** Effective grants of this browser or window on the displayed server, read after mount. */
export type ServerSession = NonNullable<Awaited<ReturnType<typeof api.session.get>>["data"]>;

/**
 * Latest dashboard state, seeded from the root loader and updated by Furin live queries.
 * Authenticated reads carry the selected torrent and, for administrators, host state.
 */
export const dashboardAtom = atom<LiveState | null>(null);
/** Null until the browser confirms its session; privileged controls stay hidden meanwhile. */
export const sessionAtom = atom<ServerSession | null>(null);
/** Connection to the displayed server, owned by the single live state driver. */
export const connectionAtom = atom<"connecting" | "connected" | "reconnecting">("connecting");
export const modalAtom = atom<ModalKind | null>(null);
export const settingsBackPathAtom = atom("/");
export const anilistBackPathAtom = atom<"/anilist" | "/anilist/notifications">("/anilist");
export const anilistHasUpdatesAtom = atom(false);
export const anilistNotificationRevisionAtom = atom(0);
export const themeAtom = atom<ThemePreference>("system");
export type DetailPosition = "right" | "bottom";
export const detailPositionAtom = atom<DetailPosition>("right");
export const globalSearchOpenAtom = atom<boolean | { query: string; destinationId: string }>(false);
export const recentSearchesAtom = atom<string[]>([]);
export const searchDestinationAtom = atom<string | null>(null);

export function createTofuStore(dashboard: LibraryState, detailPosition: DetailPosition) {
  const store = createStore();
  store.set(dashboardAtom, { ...dashboard, detailHost: null, host: null });
  store.set(themeAtom, dashboard.appearance.theme);
  store.set(detailPositionAtom, detailPosition);
  return store;
}

/** Appearance is a preference of this device for this server, never a server setting. */
export function themeStorageKey(serverId: string) {
  return `tofu-theme:${serverId}`;
}

/** Where the torrent details sit next to the library: a cookie of this device, read by SSR. */
export const detailPositionCookie = "tofu-detail-position";

export type ModalKind =
  | FormModalKind
  | { type: "automation"; destinationId: string; section: AutomationSection }
  | { type: "deleteDestination"; destination: Destination };
