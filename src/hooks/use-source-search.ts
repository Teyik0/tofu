import { useCallback, useRef, useState, useSyncExternalStore } from "react";

import type { FeedRelease } from "../api/modules/discovery/model";
import type { SourcePluginId } from "../api/modules/plugins/model";
import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";

interface SearchSnapshot {
  key: string;
  sources: SourceSearchState[];
}

export function useSourceSearch(query: string, sourceIds: SourcePluginId[]) {
  const [version, setVersion] = useState(0);
  const ids = sourceIds.join(",");
  const key = JSON.stringify([query, ids, version]);
  const snapshot = useRef<SearchSnapshot>({ key: "", sources: [] });
  const searchable = query.length >= 2;

  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!(searchable && ids)) {
        return () => {
          // The query is too short or has no sources; nothing is running.
        };
      }
      const selected = ids.split(",") as SourcePluginId[];
      const controller = new AbortController();
      const finish = (state: SourceSearchState) => {
        if (controller.signal.aborted || snapshot.current.key !== key) {
          return;
        }
        snapshot.current = {
          key,
          sources: snapshot.current.sources.map((source) =>
            source.sourceId === state.sourceId ? state : source,
          ),
        };
        onChange();
      };
      const timer = setTimeout(() => {
        snapshot.current = {
          key,
          sources: selected.map((sourceId) => ({
            error: null,
            loading: true,
            releases: [],
            sourceId,
            warning: null,
          })),
        };
        onChange();
        const search = async () => {
          await Promise.all(
            selected.map(async (sourceId) => {
              try {
                const { data: result, error: failure } = await api.discover.post(
                  { query, sources: [sourceId] },
                  { fetch: { signal: controller.signal } },
                );
                if (failure) {
                  throw failure;
                }
                finish({
                  error:
                    result.errors.find((error) => error.sourceId === sourceId)?.message ?? null,
                  loading: false,
                  releases: result.releases,
                  sourceId,
                  warning: result.search?.warning ?? null,
                });
              } catch (cause) {
                finish({
                  error: errorMessage(cause, "Unable to search the source"),
                  loading: false,
                  releases: [],
                  sourceId,
                  warning: null,
                });
              }
            }),
          );
        };
        void search();
      }, 400);
      return () => {
        clearTimeout(timer);
        controller.abort();
      };
    },
    [ids, key, query, searchable],
  );
  const latest = useSyncExternalStore(
    subscribe,
    () => snapshot.current,
    () => ({ key: "", sources: [] }),
  );

  let sources: SourceSearchState[] = [];
  if (searchable) {
    sources =
      latest.key === key
        ? latest.sources
        : sourceIds.map((sourceId) => ({
            error: null,
            loading: true,
            releases: [],
            sourceId,
            warning: null,
          }));
  }
  return { retry: () => setVersion((value) => value + 1), sources };
}

export interface SourceSearchState {
  error: string | null;
  loading: boolean;
  releases: FeedRelease[];
  sourceId: SourcePluginId;
  warning: string | null;
}
