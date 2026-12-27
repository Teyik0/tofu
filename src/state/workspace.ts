import { atom, createStore } from "jotai";

import type { Destination } from "../api/modules/destinations/model";
import type { LibraryState, LiveState } from "../api/modules/torrents/helpers/projection";
import type { ThemePreference } from "../api/modules/torrents/helpers/settings-model";
import type { AutomationSection } from "../components/automation/automation-center";
import type { FormModalKind } from "../components/modals/modal";
import type { api } from "../lib/client";
import type { LibrarySort } from "../lib/library-sort";
import { defaultLibrarySort } from "../lib/library-sort";
import { torrentReplica } from "../lib/torrent-replica";

/** Effective grants of this browser or window on the displayed server, read after mount. */
export type ServerSession = NonNullable<Awaited<ReturnType<typeof api.session.get>>["data"]>;

/**
 * Latest dashboard state, seeded from the root loader and updated by Furin live queries.
 * Authenticated reads carry the selected torrent and, for administrators, host state.
 */
export const dashboardAtom = atom<LiveState | null>(null);
export const torrentReplicaAtom = atom(torrentReplica());
/** Null until the browser confirms its session; privileged controls stay hidden meanwhile. */
export const sessionAtom = atom<ServerSession | null>(null);
/** Connection to the displayed server, owned by the single live state driver. */
export const connectionAtom = atom<"connecting" | "connected" | "reconnecting">("connecting");
export const modalAtom = atom<ModalKind | null>(null);
export const anilistBackPathAtom = atom<"/anilist" | "/anilist/notifications">("/anilist");
export const anilistHasUpdatesAtom = atom(false);
export const anilistNotificationRevisionAtom = atom(0);
export const themeAtom = atom<ThemePreference>("system");
export type DetailPosition = "right" | "bottom";
export const detailPositionAtom = atom<DetailPosition>("right");
export type LibraryView = "tree" | "list";
export const libraryViewAtom = atom<LibraryView>("tree");
export const librarySortAtom = atom<LibrarySort>(defaultLibrarySort);
export type AniListView = "cards" | "compact" | "list";
export const anilistViewAtom = atom<AniListView>("cards");
export const globalSearchOpenAtom = atom<boolean | { query: string; destinationId: string }>(false);
export const recentSearchesAtom = atom<string[]>([]);
export const searchDestinationAtom = atom<string | null>(null);

/** Layout choices of this device, read from cookies by SSR so the first paint already uses them. */
export interface DevicePreferences {
  anilistView: AniListView;
  detailPosition: DetailPosition;
  librarySort: LibrarySort;
  libraryView: LibraryView;
}

export function createTofuStore(dashboard: LibraryState, preferences: DevicePreferences) {
  const store = createStore();
  store.set(dashboardAtom, { ...dashboard, detailHost: null, host: null });
  store.set(themeAtom, dashboard.appearance.theme);
  store.set(detailPositionAtom, preferences.detailPosition);
  store.set(libraryViewAtom, preferences.libraryView);
  store.set(librarySortAtom, preferences.librarySort);
  store.set(anilistViewAtom, preferences.anilistView);
  return store;
}

/** Appearance is a preference of this device for this server, never a server setting. */
export function themeStorageKey(serverId: string) {
  return `tofu-theme:${serverId}`;
}

/** Where the torrent details sit next to the library: a cookie of this device, read by SSR. */
export const detailPositionCookie = "tofu-detail-position";
export const libraryViewCookie = "tofu-library-view";
export const librarySortCookie = "tofu-library-sort";
export const anilistViewCookie = "tofu-anilist-view";

export type ModalKind =
  | FormModalKind
  | { type: "automation"; destinationId: string; section: AutomationSection }
  | { type: "deleteDestination"; destination: Destination };
