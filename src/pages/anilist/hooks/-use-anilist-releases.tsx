import { useState } from "react";

import type { AniListEntry, AniListMedia } from "../../../api/modules/anilist/helpers/types";
import type { AniListReleaseSearch } from "../../../api/modules/anilist/services/release-search";
import type { FeedRelease } from "../../../api/modules/discovery/model";
import { useMountedLoad } from "../../../hooks/use-mounted-load";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";

export function useAniListReleases(entry: AniListMedia | AniListEntry, enabled: boolean) {
  const { mediaId } = entry;
  const listed = "progress" in entry;
  const [result, setResult] = useState<AniListReleaseSearch | null>(null);
  const [partial, setPartial] = useState<FeedRelease[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [searchVersion, setSearchVersion] = useState(0);
  const [releaseError, setReleaseError] = useState<string | null>(null);
  const reload = () => {
    setLoading(true);
    setReleaseError(null);
    setSearchVersion((value) => value + 1);
  };
  // Explicit retry keys restart the committed request.
  const searchRef = useMountedLoad<HTMLDivElement>(
    [enabled, mediaId, searchVersion],
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Handle incremental updates, final errors and cancellation in the same request.
    async (signal) => {
      setResult(null);
      setPartial([]);
      setReleaseError(null);
      setLoading(enabled);
      if (!enabled) {
        return;
      }
      try {
        const { data, error } = await api.anilist
          .entries({ mediaId })
          .releases.stream.post({}, { fetch: { signal } });
        if (error) {
          throw error;
        }
        for await (const message of data) {
          if (signal.aborted) {
            return;
          }
          const event = message.data;
          if (event.type === "error") {
            setReleaseError(event.detail);
          } else if (event.type === "complete") {
            setResult(event.result);
          } else {
            setPartial(event.releases);
          }
        }
      } catch (cause) {
        if (!signal.aborted) {
          setReleaseError(errorMessage(cause, "Unable to find releases"));
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
  );

  const settledStatus = releaseError ? "failed" : "ready";
  const releaseStatus: "searching" | typeof settledStatus = loading ? "searching" : settledStatus;
  const numbered = new Map<number, FeedRelease[]>();
  const packs: FeedRelease[] = [];
  for (const release of result?.releases ?? partial) {
    if (release.pack || release.episode === null) {
      packs.push(release);
    } else {
      const group = numbered.get(release.episode) ?? [];
      group.push(release);
      numbered.set(release.episode, group);
    }
  }
  const episodes = [
    ...new Set([
      ...numbered.keys(),
      ...(listed ? entry.completedEpisodes : []),
      ...Array.from({ length: entry.episodes ?? 0 }, (_, index) => index + 1),
    ]),
  ].sort((a, b) => a - b);

  return {
    available: numbered.size,
    episodes,
    error: releaseError,
    loading,
    numbered,
    packs,
    releaseStatus,
    reload,
    result,
    searchRef,
  };
}
