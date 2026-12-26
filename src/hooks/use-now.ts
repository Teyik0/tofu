import { useCallback, useRef, useSyncExternalStore } from "react";

/** Refreshes relative dates and countdowns while the view is mounted. */
export function useNow(interval: number) {
  const now = useRef(Date.now());
  const subscribe = useCallback(
    (onChange: () => void) => {
      const timer = setInterval(() => {
        now.current = Date.now();
        onChange();
      }, interval);
      return () => clearInterval(timer);
    },
    [interval],
  );
  return useSyncExternalStore(
    subscribe,
    () => now.current,
    () => now.current,
  );
}
