import { defineRoute } from "@teyik0/furin";
import { useAtom, useAtomValue } from "jotai";
import { useContext } from "react";

import { useAsyncAction } from "@/hooks/use-async-action";
import { useNow } from "@/hooks/use-now";
import type { AniListView } from "@/state/workspace";
import { anilistViewAtom, anilistViewCookie, dashboardAtom } from "@/state/workspace";

import type { AniListCatalogFilters } from "../../api/modules/anilist/helpers/catalog";
import type { LibraryState } from "../../api/modules/torrents/helpers/projection";
import { browseRequest, catalogSortOptions } from "./-browse-filters";
import {
  anilistCatalogSortAtom,
  aniListContext,
  anilistFiltersAtom,
  anilistListSortAtom,
  anilistSearchAtom,
  anilistSelectedAtom,
} from "./-context";
import { AniListEpisodeModal } from "./-episode-modal";
import { pageBodyClass } from "./-header";
import { LibraryControls } from "./-library-controls";
import type { SortValue } from "./-library-filters";
import { sortOptions, useLibraryFilters } from "./-library-filters";
import { LibraryResults } from "./-library-results";
import { useAniListCatalog } from "./hooks/-use-anilist-catalog";

export const route = defineRoute("/anilist/")
  .config({ mode: "ssr" })
  .head(() => ({ meta: [{ title: "AniList — Tofu" }] }))
  .page(({ dashboard: loaded }) => {
    const context = useContext(aniListContext);
    if (!(context && loaded)) {
      return null;
    }
    return <AniListLibrary context={context} loaded={loaded} />;
  });

function AniListLibrary({
  loaded,
  context: { anilist: state, automation: automationState, openSettings },
}: {
  loaded: LibraryState;
  context: NonNullable<React.ContextType<typeof aniListContext>>;
}) {
  const dashboard = useAtomValue(dashboardAtom) ?? { ...loaded, detailHost: null, host: null };
  const actions = useAsyncAction("Unable to update AniList");
  const [search, setSearch] = useAtom(anilistSearchAtom);
  const [listSort, setListSort] = useAtom(anilistListSortAtom);
  const [catalogSort, setCatalogSort] = useAtom(anilistCatalogSortAtom);
  const browsing = state.visibleStatuses.length === 0;
  const sort = browsing ? catalogSort : listSort;
  const setSort = (value: SortValue) => {
    if (value !== "progress" && value !== "year" && browsing) {
      setCatalogSort(value);
    } else {
      setListSort(value);
    }
  };
  const [filters, setFilters] = useAtom(anilistFiltersAtom);
  const requestFilters: AniListCatalogFilters = {
    ...browseRequest(filters),
    formats: filters.formats,
    genres: filters.genres,
    search,
    season: filters.season === "any" ? undefined : filters.season,
    sort: catalogSort,
    year: filters.year === "any" ? undefined : Number(filters.year),
  };
  const catalog = useAniListCatalog(browsing, requestFilters);
  const now = useNow(60_000);
  const model = useLibraryFilters(
    state,
    catalog.options,
    browsing,
    search,
    sort,
    now,
    catalog.data,
    filters,
    setFilters,
  );
  const [selected, setSelected] = useAtom(anilistSelectedAtom);
  const selectedEntry = selected
    ? (state.entries.find((entry) => entry.mediaId === selected.mediaId) ?? selected)
    : null;
  const [view, setViewState] = useAtom(anilistViewAtom);
  const setView = (next: AniListView) => {
    setViewState(next);
    // biome-ignore lint/suspicious/noDocumentCookie: SSR reads this device preference from the request.
    document.cookie = `${anilistViewCookie}=${next}; path=/; max-age=31536000; samesite=lax`;
  };
  return (
    <>
      <div className={pageBodyClass} ref={catalog.requestRef}>
        <LibraryControls
          availableSorts={browsing ? catalogSortOptions : sortOptions}
          browsing={browsing}
          catalog={catalog}
          model={model}
          search={search}
          setSearch={setSearch}
          setSort={setSort}
          setView={setView}
          sort={sort}
          view={view}
        />
        <LibraryResults
          actions={actions}
          browsing={browsing}
          catalog={catalog}
          entries={model.entries}
          now={now}
          openMedia={setSelected}
          openSettings={openSettings}
          state={state}
          view={view}
        />
      </div>
      {selectedEntry ? (
        <AniListEpisodeModal
          authenticated={state.authenticated}
          automation={automationState}
          close={() => setSelected(null)}
          dashboard={dashboard}
          entry={selectedEntry}
          key={selectedEntry.mediaId}
        />
      ) : null}
    </>
  );
}
