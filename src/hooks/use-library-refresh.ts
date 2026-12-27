import { useStore } from "jotai";
import { useCallback } from "react";

import { api } from "../lib/client";
import { useRefresh } from "../lib/navigation";
import { dashboardAtom, torrentReplicaAtom } from "../state/workspace";

export function useLibraryRefresh() {
  const reload = useRefresh();
  const store = useStore();
  return useCallback(async () => {
    const replica = store.get(torrentReplicaAtom);
    const opened = store.get(dashboardAtom)?.detail?.id;
    const { data, error } = await api.state.get({
      headers: replica.headers(),
      query: { detail: opened ? "true" : "false", selected: opened },
    });
    if (error) {
      await reload();
    } else {
      store.set(dashboardAtom, { ...data, torrents: replica.apply(data) });
    }
  }, [reload, store]);
}
