import { useMutation } from "@teyik0/furin/client";
import { useRouter } from "@teyik0/furin/link";
import { useStore } from "jotai";
import { useCallback, useEffectEvent, useRef } from "react";

import type { OpenedTorrent } from "../api/modules/desktop/opening";
import { api } from "../lib/client";
import { showTorrent } from "../lib/navigation";
import { modalAtom } from "../state/workspace";

/** Shows the add dialog for each magnet link or .torrent file opened from the system. */
export function OpenedTorrents({ serverId }: { serverId: string }) {
  const store = useStore();
  const router = useRouter();
  const waiting = useRef<readonly OpenedTorrent[]>([]);
  // Each opened torrent is presented once, even before the stream confirms its removal.
  const handled = useRef(new Set<string>());
  const dismiss = useMutation((id: string) => api.desktop.openings({ id }).delete());

  const presentNext = useEffectEvent(() => {
    const modal = store.get(modalAtom);
    if (modal?.type === "open") {
      // Another window added or dismissed this torrent.
      if (!waiting.current.some((torrent) => torrent.id === modal.torrent.id)) {
        store.set(modalAtom, null);
      }
      return;
    }
    if (modal !== null) {
      return;
    }
    const next = waiting.current.find((torrent) => !handled.current.has(torrent.id));
    if (!next) {
      return;
    }
    handled.current.add(next.id);
    if (next.existing) {
      void showTorrent(router, serverId, next.existing.destinationId, next.infoHash);
      void dismiss.mutateAsync(next.id);
      return;
    }
    store.set(modalAtom, { torrent: next, type: "open" });
  });

  const followOpenings = useCallback(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const follow = async () => {
      while (!signal.aborted) {
        try {
          // biome-ignore lint/performance/noAwaitInLoops: Each reconnection waits for the previous stream to end.
          const { data } = await api.desktop.openings.get({ fetch: { signal } });
          if (data) {
            for await (const event of data) {
              waiting.current = event.data;
              presentNext();
            }
          }
        } catch {
          // The stream reconnects below unless the layout has unmounted.
        }
        if (!signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    };
    void follow();
    // Modal changes made elsewhere (closing a dialog, another window) resume the queue.
    const unsubscribe = store.sub(modalAtom, () => presentNext());
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [store]);

  return <div hidden ref={followOpenings} />;
}
