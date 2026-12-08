import { atom } from "jotai";
import { createContext } from "react";

import type { AniListCatalogSort } from "../../api/modules/anilist/helpers/catalog";
import type { AniListMedia, AniListState } from "../../api/modules/anilist/helpers/types";
import type { AutomationState } from "../../api/modules/automation/model";
import type { SortValue } from "./-library-filters";
import { noFilters } from "./-library-filters";

// The library keeps its search, sorts, filters and opened title while the user visits other pages.
export const anilistSearchAtom = atom("");
export const anilistListSortAtom = atom<SortValue>("title");
export const anilistCatalogSortAtom = atom<AniListCatalogSort>("trending");
export const anilistFiltersAtom = atom(noFilters);
export const anilistSelectedAtom = atom<AniListMedia | null>(null);

export const aniListContext = createContext<{
  anilist: AniListState;
  automation: AutomationState;
  openSettings: () => void;
} | null>(null);
