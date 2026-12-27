import { useStore } from "jotai";
import { useCallback } from "react";

import { useRefresh } from "../lib/navigation";
import { connectionAtom } from "../state/workspace";

export function useLibraryRefresh() {
  const refresh = useRefresh();
  const store = useStore();
  return useCallback(async () => {
    if (store.get(connectionAtom) !== "connected") {
      await refresh();
    }
  }, [refresh, store]);
}
