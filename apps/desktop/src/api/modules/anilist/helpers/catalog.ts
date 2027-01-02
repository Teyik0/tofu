import { problem } from "elysia";
import * as v from "valibot";

import { integerInput } from "../../../lib/validation";
import type { AniListMediaFragment, CatalogQueryVariables } from "../graphql/generated";
import type { AniListMedia } from "./types";

export type CatalogMedia = AniListMediaFragment;
const mediaStatuses = ["RELEASING", "FINISHED", "NOT_YET_RELEASED", "CANCELLED", "HIATUS"] as const;
const mediaFormats = ["TV", "TV_SHORT", "MOVIE", "SPECIAL", "OVA", "ONA", "MUSIC"] as const;
const mediaSources = [
  "ORIGINAL",
  "MANGA",
  "LIGHT_NOVEL",
  "VISUAL_NOVEL",
  "VIDEO_GAME",
  "OTHER",
  "NOVEL",
  "DOUJINSHI",
  "ANIME",
  "WEB_NOVEL",
  "LIVE_ACTION",
  "GAME",
  "COMIC",
  "MULTIMEDIA_PROJECT",
  "PICTURE_BOOK",
] as const;

function enumValue<Value extends string>(input: string, values: readonly Value[]): Value;
function enumValue<Value extends string>(
  input: string | undefined,
  values: readonly Value[],
): Value | undefined;
function enumValue<Value extends string>(input: string | undefined, values: readonly Value[]) {
  if (input === undefined) {
    return;
  }
  const value = values.find((candidate) => candidate === input);
  // catalogSchema restricts these values before a request reaches the service.
  if (value === undefined) {
    throw new Error(`Unvalidated AniList catalog filter ${input}`);
  }
  return value;
}
const choices = (values: readonly string[]) => v.optional(v.picklist(values));
const names = v.optional(
  v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(100))),
    v.maxLength(30),
    v.check((items) => new Set(items).size === items.length, "Items must be unique"),
  ),
);
const year = v.optional(v.pipe(integerInput, v.integer(), v.minValue(1900), v.maxValue(2200)));
const count = v.optional(v.pipe(integerInput, v.integer(), v.minValue(0), v.maxValue(100_000)));
export const catalogSchema = v.strictObject({
  airingStatus: choices(mediaStatuses),
  countryOfOrigin: choices(["JP", "KR", "CN", "TW"]),
  doujin: v.optional(v.picklist(["any", "only", "exclude"])),
  durationMax: count,
  durationMin: count,
  episodesMax: count,
  episodesMin: count,
  excludedGenres: names,
  excludedTags: names,
  format: choices(mediaFormats),
  formats: v.optional(
    v.pipe(
      v.array(v.picklist(mediaFormats)),
      v.maxLength(mediaFormats.length),
      v.check((items) => new Set(items).size === items.length, "Formats must be unique"),
    ),
  ),
  genres: names,
  page: v.optional(v.pipe(integerInput, v.integer(), v.minValue(1), v.maxValue(1000))),
  search: v.optional(v.pipe(v.string(), v.maxLength(200))),
  season: v.optional(v.picklist(["WINTER", "SPRING", "SUMMER", "FALL"])),
  sort: v.optional(
    v.picklist(["title", "popularity", "score", "trending", "favourites", "added", "released"]),
  ),
  source: choices(mediaSources),
  streamingOn: v.optional(v.pipe(integerInput, v.integer(), v.minValue(1))),
  tags: names,
  year,
  yearMax: year,
  yearMin: year,
});
const mediaSort = {
  added: "ID_DESC",
  favourites: "FAVOURITES_DESC",
  popularity: "POPULARITY_DESC",
  released: "START_DATE_DESC",
  score: "SCORE_DESC",
  title: "TITLE_ROMAJI",
  trending: "TRENDING_DESC",
} as const;
/** Provider variables for valid filters, or a returned 400 when a range is inverted. */
export function catalogVariables(filters: AniListCatalogFilters) {
  for (const [min, max] of [
    [filters.yearMin, filters.yearMax],
    [filters.episodesMin, filters.episodesMax],
    [filters.durationMin, filters.durationMax],
  ]) {
    if (min !== undefined && max !== undefined && min > max) {
      return problem(400, { detail: "The minimum must not exceed the maximum" });
    }
  }
  const variables: CatalogQueryVariables = {
    countryOfOrigin: filters.countryOfOrigin,
    duration_greater: filters.durationMin === undefined ? undefined : filters.durationMin - 1,
    duration_lesser: filters.durationMax === undefined ? undefined : filters.durationMax + 1,
    episodes_greater: filters.episodesMin === undefined ? undefined : filters.episodesMin - 1,
    episodes_lesser: filters.episodesMax === undefined ? undefined : filters.episodesMax + 1,
    format: enumValue(filters.format, mediaFormats),
    format_in: filters.formats?.length
      ? filters.formats.map((format) => enumValue(format, mediaFormats))
      : undefined,
    genre_in: filters.genres?.length ? filters.genres : undefined,
    genre_not_in: filters.excludedGenres?.length ? filters.excludedGenres : undefined,
    licensedById: filters.streamingOn,
    page: filters.page ?? 1,
    search: filters.search?.trim() || undefined,
    season: filters.season,
    seasonYear: filters.year,
    sort: [...new Set([mediaSort[filters.sort ?? "trending"], "ID_DESC" as const])],
    source: enumValue(filters.source, mediaSources),
    startDate_greater:
      filters.yearMin === undefined ? undefined : (filters.yearMin - 1) * 10_000 + 1231,
    startDate_lesser:
      filters.yearMax === undefined ? undefined : (filters.yearMax + 1) * 10_000 + 101,
    status: enumValue(filters.airingStatus, mediaStatuses),
    tag_in: filters.tags?.length ? filters.tags : undefined,
    tag_not_in: filters.excludedTags?.length ? filters.excludedTags : undefined,
  };
  return variables;
}

function catalogStatistics(media: CatalogMedia) {
  return {
    averageScore: media.averageScore ?? null,
    countryOfOrigin: media.countryOfOrigin ?? null,
    duration: media.duration ?? null,
    endDate: media.endDate ?? null,
    favourites: media.favourites ?? null,
    isAdult: media.isAdult ?? null,
    isLicensed: media.isLicensed ?? null,
    nextAiringEpisode: media.nextAiringEpisode ?? null,
    popularity: media.popularity ?? null,
    releaseDate: media.startDate ?? null,
    source: media.source ?? null,
    studios: (media.studios?.nodes ?? []).flatMap((studio) => (studio?.name ? [studio.name] : [])),
    tags: (media.tags ?? []).flatMap((tag) =>
      tag && tag.rank !== null && tag.isAdult !== null
        ? [{ isAdult: tag.isAdult, name: tag.name, rank: tag.rank }]
        : [],
    ),
    trending: media.trending ?? null,
  };
}
export function catalogMedia(media: CatalogMedia): AniListMedia {
  const aliases = [
    ...new Set(
      [
        media.title?.romaji,
        media.title?.english,
        media.title?.native,
        media.title?.userPreferred,
        ...(media.synonyms ?? []),
      ].filter((name): name is string => typeof name === "string" && name.trim().length > 0),
    ),
  ].slice(0, 30);
  return {
    ...catalogStatistics(media),
    airingStatus: media.status ?? null,
    aliases,
    bannerImage: media.bannerImage ?? null,
    coverColor: media.coverImage?.color ?? null,
    coverImage: media.coverImage?.extraLarge ?? media.coverImage?.large ?? null,
    episodes: media.episodes ?? null,
    format: media.format ?? null,
    genres: (media.genres ?? []).filter((genre): genre is string => typeof genre === "string"),
    mediaId: media.id,
    season: media.season ?? null,
    seasonYear: media.seasonYear ?? null,
    siteUrl: media.siteUrl ?? null,
    startDate: media.startDate?.year
      ? media.startDate.year * 10_000 +
        (media.startDate.month ?? 0) * 100 +
        (media.startDate.day ?? 0)
      : null,
    streamingOn: (media.externalLinks ?? []).flatMap((link) =>
      link?.type === "STREAMING" && !link.isDisabled && link.siteId !== null ? [link.siteId] : [],
    ),
    title: aliases[0] ?? `Anime ${media.id}`,
  };
}

export type AniListCatalogFilters = v.InferOutput<typeof catalogSchema>;

export type AniListCatalogSort = NonNullable<AniListCatalogFilters["sort"]>;
