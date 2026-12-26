import { useMutation } from "@teyik0/furin/client";
import { useRouter } from "@teyik0/furin/link";
import { useAtom, useSetAtom } from "jotai";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

import type { LibraryTorrent, LiveState } from "../api/modules/torrents/helpers/projection";
import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import { selectedTorrentId, useRefresh } from "../lib/navigation";
import { armSoundCues } from "../lib/sound-cues";
import type { LibraryView } from "../state/workspace";
import { libraryViewAtom, libraryViewCookie, modalAtom } from "../state/workspace";

/** Snapshot of event subscriptions that report through side effects, never through state. */
const neverChanged = () => 0;

type Filter = "all" | "downloading" | "seeding" | "paused" | "queued" | "error";
export const filters: { id: Filter; label: string }[] = [
  { id: "all", label: "All statuses" },
  { id: "downloading", label: "Downloading" },
  { id: "seeding", label: "Seeding" },
  { id: "paused", label: "Paused" },
  { id: "queued", label: "Queued" },
  { id: "error", label: "With errors" },
];
export const statusFilters = filters.filter(
  (item): item is { id: Exclude<Filter, "all">; label: string } => item.id !== "all",
);
const matches = (torrent: LibraryTorrent, filter: Filter) =>
  filter === "all" ||
  (filter === "downloading"
    ? ["downloading", "idle", "metadata", "checking"].includes(torrent.status)
    : torrent.status === filter);
export function useTorrentLibrary({
  dashboard: data,
  activeDestination,
  requested,
}: {
  activeDestination: string | null;
  dashboard: LiveState;
  requested: string | undefined;
}) {
  // Sound cues arm on the first interaction and disarm themselves; unmounting the library removes
  // any listener that survived without an interaction.
  const armCueListeners = useCallback(() => armSoundCues(window), []);
  useSyncExternalStore(armCueListeners, neverChanged, neverChanged);
  const router = useRouter();
  const setModal = useSetAtom(modalAtom);
  const refresh = useRefresh();
  const bulk = useMutation(api.bulk.post);
  const pause = useMutation((id: string) => api.torrents({ id }).pause.post());
  const resume = useMutation((id: string) => api.torrents({ id }).resume.post());
  const repair = useMutation((id: string) => api.torrents({ id }).repair.post());
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [tagFilter, setTagFilter] = useState("all");
  const [sort, setSort] = useState<"added" | "name" | "progress" | "queue">("added");
  const [view, setViewState] = useAtom(libraryViewAtom);
  const setView = (next: LibraryView) => {
    setViewState(next);
    // biome-ignore lint/suspicious/noDocumentCookie: SSR reads this device preference from the request.
    document.cookie = `${libraryViewCookie}=${next}; path=/; max-age=31536000; samesite=lax`;
  };
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);
  const scoped = useMemo(
    () =>
      data.torrents.filter(
        (torrent) => activeDestination === null || torrent.destinationId === activeDestination,
      ),
    [data, activeDestination],
  );
  const counts = useMemo(() => {
    const totals: { [Id in (typeof statusFilters)[number]["id"]]: number } = {
      downloading: 0,
      error: 0,
      paused: 0,
      queued: 0,
      seeding: 0,
    };
    for (const torrent of scoped) {
      for (const { id } of statusFilters) {
        if (matches(torrent, id)) {
          totals[id] += 1;
        }
      }
    }
    return totals;
  }, [scoped]);
  const tags = [...new Set(scoped.flatMap((torrent) => torrent.tags))].sort((a, b) =>
    a.localeCompare(b, "en-US"),
  );
  const selectedCategory =
    categoryFilter === "none" || data.destinations.some((item) => item.id === categoryFilter)
      ? categoryFilter
      : "all";
  const selectedTag =
    tagFilter === "none" || tags.some((tag) => `tag:${tag}` === tagFilter) ? tagFilter : "all";
  const torrents = useMemo(() => {
    const query = search.toLocaleLowerCase("en-US");
    const locations = new Map(data.destinations.map((item) => [item.id, item.name]));
    return scoped
      .filter(
        (torrent) =>
          matches(torrent, filter) &&
          (selectedCategory === "all" || (torrent.categoryId ?? "none") === selectedCategory) &&
          (selectedTag === "all" ||
            (selectedTag === "none"
              ? torrent.tags.length === 0
              : torrent.tags.includes(selectedTag.slice(4)))) &&
          `${torrent.name} ${locations.get(torrent.categoryId ?? "") ?? ""} ${torrent.tags.join(" ")} ${activeDestination === null ? (locations.get(torrent.destinationId) ?? "") : ""}`
            .toLocaleLowerCase("en-US")
            .includes(query),
      )
      .sort((a, b) => {
        if (sort === "queue") {
          return a.queuePosition - b.queuePosition;
        }
        if (sort === "name") {
          return a.name.localeCompare(b.name, "en-US");
        }
        if (sort === "progress") {
          return (b.progress ?? -1) - (a.progress ?? -1);
        }
        return b.addedAt - a.addedAt;
      });
  }, [
    scoped,
    filter,
    search,
    sort,
    data.destinations,
    activeDestination,
    selectedCategory,
    selectedTag,
  ]);
  const selectedId = selectedTorrentId(data.torrents, activeDestination, requested);
  const [seenRequested, setSeenRequested] = useState(requested);
  // A torrent opened from search or added elsewhere stays visible despite the current filter:
  // clear the narrowed views during render when a new torrent is requested.
  if (requested !== seenRequested) {
    setSeenRequested(requested);
    if (requested && !torrents.some((torrent) => torrent.id === requested)) {
      setSearch("");
      setFilter("all");
      setCategoryFilter("all");
      setTagFilter("all");
    }
  }
  const destination = data.destinations.find((item) => item.id === activeDestination);
  const add = () => setModal({ destinationId: activeDestination ?? "default", type: "add" });
  const act = useCallback(
    async (key: string, task: () => Promise<unknown>) => {
      setPending((previous) => new Set(previous).add(key));
      setError(null);
      try {
        await task();
        await refresh();
      } catch (cause) {
        setError(errorMessage(cause, "An error occurred"));
      } finally {
        setPending((previous) => {
          const next = new Set(previous);
          next.delete(key);
          return next;
        });
      }
    },
    [refresh],
  );

  return {
    act,
    activeDestination,
    add,
    bulk,
    categoryFilter: selectedCategory,
    counts,
    destination,
    destinations: data.destinations,
    error,
    filter,
    host: data.host,
    pause,
    pending,
    repair,
    resume,
    router,
    scoped,
    search,
    selectedId,
    serverId: data.server.id,
    setCategoryFilter,
    setError,
    setFilter,
    setModal,
    setSearch,
    setSort,
    setTagFilter,
    setView,
    sort,
    tagFilter: selectedTag,
    tags,
    torrents,
    view,
  };
}
