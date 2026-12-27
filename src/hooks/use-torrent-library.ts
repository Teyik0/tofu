import { useMutation } from "@teyik0/furin/client";
import { useRouter } from "@teyik0/furin/link";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

import type { LibraryTorrent, LiveState } from "../api/modules/torrents/helpers/projection";
import type { BulkAction } from "../api/modules/torrents/model";
import type { LibraryReport } from "../lib/bulk-report";
import { torrentCount } from "../lib/bulk-report";
import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import type { LibrarySort } from "../lib/library-sort";
import { serializeLibrarySort, sortTorrents } from "../lib/library-sort";
import { selectedTorrentId } from "../lib/navigation";
import { armSoundCues } from "../lib/sound-cues";
import type { LibraryView } from "../state/workspace";
import {
  librarySortAtom,
  librarySortCookie,
  libraryViewAtom,
  libraryViewCookie,
  modalAtom,
  sessionAtom,
} from "../state/workspace";
import { useBulkAction } from "./use-bulk-action";
import { useLibraryRefresh } from "./use-library-refresh";
import { useLibrarySelection } from "./use-library-selection";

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

function rememberOnDevice(cookie: string, value: string) {
  // biome-ignore lint/suspicious/noDocumentCookie: SSR reads this device preference from the request.
  document.cookie = `${cookie}=${value}; path=/; max-age=31536000; samesite=lax`;
}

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
  const manage = useAtomValue(sessionAtom)?.capabilities.manage === true;
  const refresh = useLibraryRefresh();
  const runBulkAction = useBulkAction();
  const pause = useMutation((id: string) => api.torrents({ id }).pause.post());
  const resume = useMutation((id: string) => api.torrents({ id }).resume.post());
  const repair = useMutation((id: string) => api.torrents({ id }).repair.post());
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [tagFilter, setTagFilter] = useState("all");
  const [sort, setSortState] = useAtom(librarySortAtom);
  const setSort = (next: LibrarySort) => {
    setSortState(next);
    rememberOnDevice(librarySortCookie, serializeLibrarySort(next));
  };
  const [view, setViewState] = useAtom(libraryViewAtom);
  const setView = (next: LibraryView) => {
    setViewState(next);
    rememberOnDevice(libraryViewCookie, next);
  };
  const [pending, setPending] = useState<Set<string>>(() => new Set());
  const [report, setReport] = useState<LibraryReport | null>(null);
  const scoped = useMemo(
    () =>
      data.torrents.filter(
        (torrent) => activeDestination === null || torrent.destinationId === activeDestination,
      ),
    [data.torrents, activeDestination],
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
    return sortTorrents(
      scoped.filter(
        (torrent) =>
          matches(torrent, filter) &&
          (selectedCategory === "all" || (torrent.categoryId ?? "none") === selectedCategory) &&
          (selectedTag === "all" ||
            (selectedTag === "none"
              ? torrent.tags.length === 0
              : torrent.tags.includes(selectedTag.slice(4)))) &&
          (query === "" ||
            `${torrent.name} ${locations.get(torrent.categoryId ?? "") ?? ""} ${torrent.tags.join(" ")} ${activeDestination === null ? (locations.get(torrent.destinationId) ?? "") : ""}`
              .toLocaleLowerCase("en-US")
              .includes(query)),
      ),
      sort,
    );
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
  const selection = useLibrarySelection(torrents, manage);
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
      setReport(null);
      try {
        await task();
        await refresh();
      } catch (cause) {
        setReport({
          failures: [],
          message: errorMessage(cause, "An error occurred"),
          tone: "error",
        });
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

  const runBulk = (input: BulkAction) =>
    act("bulk", async () => {
      const failed = await runBulkAction(input, data.torrents);
      if (failed) {
        setReport(failed);
      } else if (input.action === "verify") {
        setReport({
          failures: [],
          message: `Verification started for ${torrentCount(input.ids.length)}. Files are checked one torrent at a time, and a torrent that fails says so in the list. Quitting Tofu stops the running check and cancels those still waiting.`,
          tone: "info",
        });
      }
    });

  return {
    ...selection,
    act,
    activeDestination,
    add,
    categoryFilter: selectedCategory,
    counts,
    destination,
    destinations: data.destinations,
    filter,
    host: data.host,
    manage,
    pause,
    pending,
    repair,
    report,
    resume,
    router,
    runBulk,
    scoped,
    search,
    selectedId,
    serverId: data.server.id,
    setCategoryFilter,
    setFilter,
    setModal,
    setReport,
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
