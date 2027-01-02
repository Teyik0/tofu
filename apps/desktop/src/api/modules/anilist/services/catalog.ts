import { Context, Effect, Layer } from "effect";
import { ElysiaStatus, problem } from "elysia";

import type { AniListCatalogFilters } from "../helpers/catalog";
import { catalogMedia, catalogVariables } from "../helpers/catalog";
import type { AniListCatalogOptions, AniListMedia } from "../helpers/types";
import { AniList } from "../service";

export class AniListCatalog extends Context.Service<AniListCatalog, Effect.Success<typeof make>>()(
  "tofu/anilist-catalog",
) {}

/** Public AniList catalog browsing; requests share the AniList request lifecycle. */
const make = Effect.gen(function* () {
  const anilist = yield* AniList;
  let optionsCache: AniListCatalogOptions | null = null;

  const catalog = Effect.fn("AniListCatalog.catalog")(function* (filters: AniListCatalogFilters) {
    const variables = catalogVariables(filters);
    if (variables instanceof ElysiaStatus) {
      return variables;
    }
    return yield* anilist.provider((request) =>
      Effect.gen(function* () {
        const { Page: page } = yield* request((signal) =>
          anilist.sdk.Catalog(variables, { accessToken: "", signal }),
        );
        if (
          !page?.pageInfo ||
          page.pageInfo.currentPage === null ||
          page.pageInfo.hasNextPage === null ||
          !page.media
        ) {
          return problem(502, { detail: "Invalid AniList catalog" });
        }
        return {
          hasNextPage: page.pageInfo.hasNextPage,
          media: page.media.flatMap((media) => (media ? [catalogMedia(media)] : [])),
          page: page.pageInfo.currentPage,
        };
      }),
    );
  });

  const catalogOptions = Effect.fn("AniListCatalog.catalogOptions")(function* () {
    if (optionsCache) {
      return optionsCache;
    }
    return yield* anilist.provider((request) =>
      Effect.gen(function* () {
        const result = yield* request((signal) =>
          anilist.sdk.CatalogOptions({}, { accessToken: "", signal }),
        );
        optionsCache = {
          genres: (result.GenreCollection ?? [])
            .filter((genre): genre is string => genre !== null)
            .toSorted((a, b) => a.localeCompare(b, "en-US")),
          streaming: (result.ExternalLinkSourceCollection ?? [])
            .flatMap((link) =>
              link?.type === "STREAMING" && !link.isDisabled
                ? [{ id: link.id, name: link.site }]
                : [],
            )
            .toSorted((a, b) => a.name.localeCompare(b.name, "en-US")),
          tags: (result.MediaTagCollection ?? [])
            .flatMap((tag) =>
              tag && tag.isAdult === false && tag.category !== null
                ? [{ category: tag.category, isAdult: tag.isAdult, name: tag.name }]
                : [],
            )
            .toSorted((a, b) => a.name.localeCompare(b.name, "en-US")),
        };
        return optionsCache;
      }),
    );
  });

  return { catalog, catalogOptions };
});

export const aniListCatalogLayer = Layer.effect(AniListCatalog, make);

export type AniListCatalogPage = Extract<
  Effect.Success<ReturnType<AniListCatalog["Service"]["catalog"]>>,
  { media: AniListMedia[] }
>;
