import { Context, Effect, Layer } from "effect";
import { ElysiaStatus, problem } from "elysia";

import { compareReleases, interpretLocally } from "../../automation/helpers/rules";
import { Automation } from "../../automation/service";
import { mappedAnimeQueries, mappedAnimeRelease } from "../../discovery/helpers/anime-mapping";
import { collectSourceQueries } from "../../discovery/helpers/sources";
import type { DiscoveryResult, FeedRelease } from "../../discovery/model";
import { classicDiscovery, Discovery } from "../../discovery/service";
import { publicRelease } from "../../plugins/helpers/releases";
import { Plugins } from "../../plugins/service";
import { TorrentClient } from "../../torrents/service";
import {
  animeQueries,
  animeReleaseCandidate,
  localAnimeSearch,
  matchesAnimeRelease,
} from "../helpers/releases";
import { AniList } from "../service";

export class AniListReleases extends Context.Service<
  AniListReleases,
  Effect.Success<typeof make>
>()("tofu/anilist-releases") {}

/** Release search for one anime across the enabled sources. */
const make = Effect.gen(function* () {
  const anilist = yield* AniList;
  const automation = yield* Automation;
  const discovery = yield* Discovery;
  const engine = yield* TorrentClient;
  const plugins = yield* Plugins;

  const searchReleases = Effect.fn("AniListReleases.releases")(function* (
    mediaId: number,
    onProgress?: (releases: FeedRelease[]) => void,
  ) {
    const original = yield* anilist.media(mediaId);
    if (original instanceof ElysiaStatus) {
      return original;
    }
    const plan = localAnimeSearch(original);
    const { entry } = plan;
    const mapping = yield* discovery.animeMapping(mediaId);
    if (!mapping) {
      return problem(502, { detail: "Episode mapping unavailable" });
    }
    const titles = mappedAnimeQueries(mapping, plan.titles);
    const sources = plugins.sourceIds().filter((id) => plugins.plugin(id).enabled);
    const { preferences } = automation.snapshot();
    const project = (result: DiscoveryResult) => {
      const matches = (release: FeedRelease) => matchesAnimeRelease(entry, preferences, release);
      const stored = discovery
        .cachedReleases()
        .map((release) => mappedAnimeRelease(entry, mapping, release))
        .filter((release): release is FeedRelease => release !== null)
        .filter(matches);
      const candidates = [
        ...new Map(
          [...stored, ...result.releases]
            .map((release) => mappedAnimeRelease(entry, mapping, release))
            .filter((release): release is FeedRelease => release !== null)
            .filter((release) => animeReleaseCandidate(entry, preferences, release))
            .map((release) => [`${release.sourceId}:${release.id}`, publicRelease(release)]),
        ).values(),
      ];
      const search = {
        ...classicDiscovery(original.title),
        aliases: entry.aliases,
        resolved: true,
        season: plan.season,
        warning: plan.warning,
      };
      const ranked = candidates.filter(matches);
      const matcher = { ...interpretLocally(entry.title, "default", preferences), season: null };
      const releases = ranked
        .filter((release) => !anilist.closed() && plugins.plugin(release.sourceId).enabled)
        .sort((a, b) => compareReleases(matcher, a, b));
      const hashes = new Set(releases.map((release) => release.infoHash));
      for (const release of stored) {
        if (release.infoHash) {
          hashes.add(release.infoHash);
        }
      }
      return {
        errors: result.errors,
        releases,
        search,
        torrents: engine.snapshot(null, false).torrents.filter((torrent) => hashes.has(torrent.id)),
      };
    };
    onProgress?.(project({ errors: [], releases: [] }).releases);
    const collected = yield* collectSourceQueries({
      active: () => true,
      concurrency: 3,
      enough: () => Effect.succeed(false),
      progress: onProgress ? (partial) => onProgress(project(partial).releases) : undefined,
      queries: (source) => {
        if (source === "nyaa") {
          return animeQueries(entry, preferences, titles);
        }
        return source === "tsundere" ? titles.slice(0, 1) : titles;
      },
      search: (sourceQuery, source) => discovery.search(sourceQuery, [source], true),
      sources,
    });
    return project(collected);
  });

  return { releases: searchReleases };
});

export const aniListReleasesLayer = Layer.effect(AniListReleases, make);

export type AniListReleaseSearch = Extract<
  Effect.Success<ReturnType<AniListReleases["Service"]["releases"]>>,
  { releases: FeedRelease[] }
>;
