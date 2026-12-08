import type {
  AniListCatalogFilters,
  AniListCatalogSort,
} from "../../api/modules/anilist/helpers/catalog";
import type {
  AniListCatalogOptions,
  AniListEntry,
  AniListMedia,
  AniListSeason,
  AniListState,
} from "../../api/modules/anilist/helpers/types";
import type { AniListCatalogPage } from "../../api/modules/anilist/services/catalog";
import type { BrowseFilters } from "./-browse-filters";
import {
  airingOptions,
  catalogSortOptions,
  compareBrowseMedia,
  countryOptions,
  matchesBrowseFilters,
  noBrowseFilters,
  sourceOptions,
} from "./-browse-filters";
export type SortValue = AniListCatalogSort | "progress" | "year";
export const sortOptions = [
  ...catalogSortOptions,
  { label: "Episode progress", value: "progress" },
  { label: "Newest year", value: "year" },
] satisfies { label: string; value: SortValue }[];
type ProgressValue = "not-started" | "in-progress" | "caught-up";
export interface Filters extends BrowseFilters {
  formats: NonNullable<AniListCatalogFilters["formats"]>;
  genres: string[];
  progress: ProgressValue | "any";
  season: AniListSeason | "any";
  tracking: "any" | "automated" | "manual";
  year: string;
}
export const noFilters: Filters = {
  ...noBrowseFilters,
  formats: [],
  genres: [],
  progress: "any",
  season: "any",
  tracking: "any",
  year: "any",
};
export const seasonOptions = [
  { label: "Any", value: "any" },
  { label: "Winter", value: "WINTER" },
  { label: "Spring", value: "SPRING" },
  { label: "Summer", value: "SUMMER" },
  { label: "Fall", value: "FALL" },
] satisfies { label: string; value: Filters["season"] }[];
export const trackingOptions = [
  { label: "Any", value: "any" },
  { label: "Has its own automation", value: "automated" },
  { label: "Uses list tracking", value: "manual" },
] satisfies { label: string; value: Filters["tracking"] }[];
export const progressOptions = [
  { label: "Any", value: "any" },
  { label: "Not started", value: "not-started" },
  { label: "In progress", value: "in-progress" },
  { label: "Caught up", value: "caught-up" },
] satisfies { label: string; value: Filters["progress"] }[];
const formatOptions = [
  { label: "Movie", value: "MOVIE" },
  { label: "Music", value: "MUSIC" },
  { label: "ONA", value: "ONA" },
  { label: "OVA", value: "OVA" },
  { label: "Special", value: "SPECIAL" },
  { label: "TV Show", value: "TV" },
  { label: "TV Short", value: "TV_SHORT" },
] satisfies { label: string; value: Filters["formats"][number] }[];
export const formatLabel = (format: string) =>
  formatOptions.find((option) => option.value === format)?.label ?? format.replaceAll("_", " ");
function progressOf(entry: AniListEntry): ProgressValue {
  if (entry.progress === 0) {
    return "not-started";
  }
  return entry.episodes !== null && entry.progress >= entry.episodes ? "caught-up" : "in-progress";
}

export function useLibraryFilters(
  state: AniListState,
  catalogOptions: AniListCatalogOptions | null,
  browsing: boolean,
  search: string,
  sort: SortValue,
  now: number,
  currentCatalog: AniListCatalogPage | null,
  filters: Filters,
  setFilters: React.Dispatch<React.SetStateAction<Filters>>,
) {
  const update = (patch: Partial<Filters>) => setFilters((previous) => ({ ...previous, ...patch }));

  const statuses = new Set(state.visibleStatuses);
  const formatsSelected = new Set<string>(filters.formats);
  const listed = state.entries.filter((entry) => statuses.has(entry.status));
  const genres = [
    ...new Set([
      ...(catalogOptions?.genres ?? []),
      ...state.entries.flatMap((entry) => entry.genres),
    ]),
  ].sort((a, b) => a.localeCompare(b, "en-US"));
  const years = Array.from({ length: new Date(now).getFullYear() + 2 - 1940 + 1 }, (_, index) =>
    String(new Date(now).getFullYear() + 2 - index),
  );
  const formats = formatOptions.map((option) => option.value);
  const query = search.toLocaleLowerCase("en-US");
  const libraryEntries = listed
    .filter(
      (entry) =>
        entry.aliases.some((title) => title.toLocaleLowerCase("en-US").includes(query)) &&
        filters.genres.every((genre) => entry.genres.includes(genre)) &&
        (filters.year === "any" || String(entry.seasonYear) === filters.year) &&
        (filters.season === "any" || entry.season === filters.season) &&
        (!filters.formats.length || (entry.format !== null && formatsSelected.has(entry.format))) &&
        (filters.tracking === "any" ||
          (filters.tracking === "automated") === (entry.automationId !== null)) &&
        (filters.progress === "any" || progressOf(entry) === filters.progress) &&
        matchesBrowseFilters(entry, filters),
    )
    .toSorted((a, b) =>
      sort === "progress"
        ? b.progress - a.progress || a.title.localeCompare(b.title, "en-US")
        : sort === "year"
          ? (b.seasonYear ?? 0) - (a.seasonYear ?? 0) || a.title.localeCompare(b.title, "en-US")
          : compareBrowseMedia(a, b, sort),
    );
  const trackedMedia = new Map(state.entries.map((entry) => [entry.mediaId, entry]));
  const entries: (AniListEntry | AniListMedia)[] = browsing
    ? (currentCatalog?.media ?? []).map((media) => {
        const tracked = trackedMedia.get(media.mediaId);
        return tracked
          ? {
              ...media,
              automationId: tracked.automationId,
              completedEpisodes: tracked.completedEpisodes,
              progress: tracked.progress,
              status: tracked.status,
            }
          : media;
      })
    : libraryEntries;
  const single = (
    fields: {
      key:
        | "airingStatus"
        | "countryOfOrigin"
        | "source"
        | "streamingOn"
        | "year"
        | "season"
        | "tracking"
        | "progress";
      options: { label: string; value: string }[];
    }[],
  ) =>
    fields.flatMap(({ key, options }) =>
      filters[key] === "any"
        ? []
        : [
            {
              clear: () => update({ [key]: "any" }),
              key,
              label: options.find((option) => option.value === filters[key])?.label ?? filters[key],
            },
          ],
    );
  const activeFilters = [
    ...(
      [
        ["genres", "genre", ""],
        ["tags", "tag", ""],
        ["excludedGenres", "excluded-genre", "Exclude "],
        ["excludedTags", "excluded-tag", "Exclude "],
      ] as const
    ).flatMap(([key, id, prefix]) =>
      filters[key].map((value) => ({
        clear: () => update({ [key]: filters[key].filter((item) => item !== value) }),
        key: `${id}:${value}`,
        label: `${prefix}${value}`,
      })),
    ),
    ...single([
      { key: "airingStatus", options: airingOptions },
      { key: "countryOfOrigin", options: countryOptions },
      { key: "source", options: sourceOptions },
      {
        key: "streamingOn",
        options:
          catalogOptions?.streaming.map((site) => ({ label: site.name, value: String(site.id) })) ??
          [],
      },
    ]),
    ...(
      [
        ["yearMin", "Year ≥"],
        ["yearMax", "Year ≤"],
        ["episodesMin", "Episodes ≥"],
        ["episodesMax", "Episodes ≤"],
        ["durationMin", "Minutes ≥"],
        ["durationMax", "Minutes ≤"],
      ] as const
    ).flatMap(([key, label]) =>
      filters[key]
        ? [{ clear: () => update({ [key]: "" }), key, label: `${label} ${filters[key]}` }]
        : [],
    ),
    ...single([
      { key: "year", options: [] },
      { key: "season", options: seasonOptions },
    ]),
    ...filters.formats.map((format) => ({
      clear: () => update({ formats: filters.formats.filter((item) => item !== format) }),
      key: `format:${format}`,
      label: formatLabel(format),
    })),
    ...(browsing
      ? []
      : single([
          { key: "tracking", options: trackingOptions },
          { key: "progress", options: progressOptions },
        ])),
  ];
  return {
    activeFilters,
    clear: () => setFilters(noFilters),
    entries,
    filters,
    formats,
    genres,
    update,
    years,
  };
}
