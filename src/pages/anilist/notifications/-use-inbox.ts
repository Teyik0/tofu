import { useMutation } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import type { ContextType } from "react";
import { useCallback, useEffectEvent, useRef, useState } from "react";

import type { NotificationFilters } from "@/api/modules/anilist/model";
import type { AniListInbox } from "@/api/modules/anilist/services/notifications";
import { useAsyncAction } from "@/hooks/use-async-action";
import { useMountedLoad } from "@/hooks/use-mounted-load";
import { api } from "@/lib/client";
import { errorMessage } from "@/lib/errors";
import { anilistNotificationRevisionAtom, dashboardAtom } from "@/state/workspace";

import type { aniListContext } from "../-context";

export function useInbox(state: NonNullable<ContextType<typeof aniListContext>>) {
  const revision = useAtomValue(anilistNotificationRevisionAtom);
  const dashboard = useAtomValue(dashboardAtom);
  const availability = JSON.stringify(
    dashboard?.torrents.map((torrent) => [
      torrent.id,
      torrent.status,
      torrent.progress === 1,
      torrent.storageIssue,
    ]),
  );
  const [category, setCategory] = useState<NotificationFilters["category"]>("all");
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [inbox, setInbox] = useState<AniListInbox | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const actions = useAsyncAction("Unable to mark notifications as read");
  const markRead = useMutation(api.anilist.notifications.read.post);
  const readAttempt = useRef<AniListInbox | null>(null);
  const feedNode = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<ReturnType<typeof notificationScrollAnchor>>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Restore the visible row after React commits the refreshed inbox.
  const restoreScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) {
        return;
      }
      const anchor = anchorRef.current;
      anchorRef.current = null;
      if (anchor?.row.isConnected) {
        anchor.scroller.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
      }
    },
    [inbox],
  );

  // The notification feed element anchors the inbox requests: attaching this callback loads the
  // requested pages, and the request aborts when it is replaced by another or the feed unmounts.
  // Feed node placement is kept separately for the scroll anchor captured below. It rechecks on
  // inbox changes, local torrent lifecycle changes and explicit retries, not every workspace
  // revalidation.
  const loadFeed = useMountedLoad<HTMLDivElement>(
    [state.anilist.authenticated, category, page, attempt, revision, availability],
    async (signal, node) => {
      feedNode.current = node;
      signal.addEventListener("abort", () => {
        feedNode.current = null;
      });
      if (!state.anilist.authenticated) {
        return;
      }
      setError(null);
      try {
        const responses = await Promise.all(
          Array.from({ length: page }, (_, index) =>
            api.anilist.notifications.get({
              fetch: { signal },
              query: { category, page: index + 1 },
            }),
          ),
        );
        if (signal.aborted) {
          return;
        }
        const failure = responses.find((response) => response.error)?.error;
        if (failure) {
          setError(errorMessage(failure, "Unable to load notifications"));
          return;
        }
        const pages = responses.flatMap(({ data }) => (data ? [data] : []));
        const lastPage = pages.at(-1);
        if (lastPage) {
          anchorRef.current = notificationScrollAnchor(feedNode.current);
          setInbox({
            ...lastPage,
            notifications: [
              ...new Map(
                pages
                  .flatMap((result) => result.notifications)
                  .map((notification) => [notification.id, notification]),
              ).values(),
            ],
          });
        }
      } catch (cause) {
        if (!signal.aborted) {
          setError(errorMessage(cause, "Unable to load notifications"));
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
  );

  const markVisibleAsRead = useEffectEvent(() => {
    if (
      !inbox?.unreadCount ||
      loading ||
      error ||
      actions.busy ||
      document.visibilityState !== "visible" ||
      readAttempt.current === inbox
    ) {
      return;
    }
    const viewedInbox = inbox;
    readAttempt.current = viewedInbox;
    actions.action(async () => {
      await markRead.mutateAsync({});
      setInbox((current) => (current === viewedInbox ? { ...current, unreadCount: 0 } : current));
    });
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: Check the committed inbox again when loading or a previous read completes.
  const visibilityRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) {
        return;
      }
      markVisibleAsRead();
      document.addEventListener("visibilitychange", markVisibleAsRead);
      return () => document.removeEventListener("visibilitychange", markVisibleAsRead);
    },
    [inbox, loading, error, actions.busy],
  );

  const inboxPage = inbox?.page;
  const hasNextPage = inbox?.hasNextPage;
  // The invisible end element anchors the endless page observer: attaching this callback keeps the
  // observer in step with the request state, detaching disconnects it.
  const observeInboxEnd = useCallback(
    (node: HTMLDivElement | null) => {
      if (
        node === null ||
        !(state.anilist.authenticated && hasNextPage) ||
        inboxPage === undefined ||
        loading ||
        error ||
        actions.busy
      ) {
        return;
      }
      const observer = new IntersectionObserver(
        (observations) => {
          if (observations.some((observation) => observation.isIntersecting)) {
            observer.disconnect();
            setLoading(true);
            setPage(inboxPage + 1);
          }
        },
        { rootMargin: "300px 0px" },
      );
      observer.observe(node);
      return () => observer.disconnect();
    },
    [state.anilist.authenticated, hasNextPage, inboxPage, loading, error, actions.busy],
  );

  return {
    actions,
    category,
    endRef: observeInboxEnd,
    error,
    feedRef: loadFeed,
    inbox,
    loading,
    restoreScrollRef,
    setAttempt,
    setCategory,
    setInbox,
    setLoading,
    setPage,
    visibilityRef,
  };
}

function notificationScrollAnchor(feed: HTMLDivElement | null) {
  if (!feed) {
    return null;
  }
  let scroller = document.scrollingElement;
  for (let parent = feed.parentElement; parent; parent = parent.parentElement) {
    const overflow = getComputedStyle(parent).overflowY;
    if (
      parent.scrollHeight > parent.clientHeight &&
      (overflow === "auto" || overflow === "scroll")
    ) {
      scroller = parent;
      break;
    }
  }
  if (!scroller || scroller.scrollTop === 0) {
    return null;
  }
  const viewportTop =
    scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
  const row = [...feed.querySelectorAll<HTMLElement>(".notification-row")].find(
    (element) => element.getBoundingClientRect().bottom > viewportTop,
  );
  return row ? { row, scroller, top: row.getBoundingClientRect().top } : null;
}
