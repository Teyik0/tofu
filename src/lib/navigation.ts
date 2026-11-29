import { useRouter } from "@teyik0/furin/link";
import { useCallback } from "react";

import type { LibraryTorrent } from "../api/modules/torrents/projection";

type Router = ReturnType<typeof useRouter>;
const THREAD_PATH = /^\/thread\/(?<serverId>[^/]+)\/(?<threadId>[^/]+)\/?$/u;

export function threadFromPath(path: string) {
  const groups = THREAD_PATH.exec(path)?.groups;
  if (!(groups?.serverId && groups.threadId)) {
    return null;
  }
  // The incoming URL can contain malformed percent escapes.
  try {
    return {
      serverId: decodeURIComponent(groups.serverId),
      threadId: decodeURIComponent(groups.threadId),
    };
  } catch {
    return null;
  }
}

export type ThreadSelection = NonNullable<ReturnType<typeof threadFromPath>>;

export function isPreferencesPath(path: string) {
  return (
    path === "/options" ||
    path.startsWith("/options/") ||
    path === "/plugins" ||
    path.startsWith("/plugins/")
  );
}

export function destinationFromPath(path: string, serverId: string) {
  if (path === "/anilist" || path.startsWith("/anilist/")) {
    return "anilist";
  }
  const thread = threadFromPath(path);
  return thread?.serverId === serverId ? thread.threadId : null;
}

/** The torrent shown in the detail pane of a library page: the requested one, else the newest; null only when the page has none. */
export function selectedTorrentId(
  torrents: LibraryTorrent[],
  destinationId: string | null,
  requested: string | undefined,
) {
  let selected: LibraryTorrent | null = null;
  for (const torrent of torrents) {
    if (destinationId !== null && torrent.destinationId !== destinationId) {
      continue;
    }
    if (torrent.id === requested) {
      return torrent.id;
    }
    if (!selected || torrent.addedAt > selected.addedAt) {
      selected = torrent;
    }
  }
  return selected?.id ?? null;
}

export function isSupersededNavigation(cause: unknown) {
  return Boolean(
    cause && typeof cause === "object" && "name" in cause && cause.name === "AbortError",
  );
}

async function ignoreSuperseded(task: Promise<void>) {
  try {
    await task;
  } catch (cause) {
    if (!isSupersededNavigation(cause)) {
      throw cause;
    }
  }
}

export function useRefresh() {
  const router = useRouter();
  return useCallback(() => ignoreSuperseded(router.refresh()), [router.refresh]);
}

/** Opens a library page with `torrent` selected, or on its newest torrent when undefined. */
export function showTorrent(
  router: Router,
  serverId: string,
  destinationId: string | null,
  torrent: string | undefined,
) {
  return ignoreSuperseded(
    destinationId === null
      ? router.navigate({ resetScroll: false, search: { torrent }, to: "/" })
      : router.navigate({
          params: { serverId, threadId: destinationId },
          resetScroll: false,
          search: { torrent },
          to: "/thread/:serverId/:threadId",
        }),
  );
}

export async function showDestination(
  router: Router,
  serverId: string,
  destinationId: string | null,
  activeDestination: string | null,
) {
  if (destinationId && destinationId !== activeDestination) {
    await showTorrent(router, serverId, destinationId, undefined);
  } else {
    await ignoreSuperseded(router.refresh());
  }
}

export function backToWorkspace(router: Router, path: string) {
  const thread = threadFromPath(path);
  return ignoreSuperseded(
    thread
      ? router.navigate({
          params: thread,
          resetScroll: false,
          to: "/thread/:serverId/:threadId",
        })
      : router.navigate({ resetScroll: false, to: path === "/anilist" ? "/anilist" : "/" }),
  );
}
