import { useCallback, useEffectEvent, useRef, useSyncExternalStore } from "react";

export function useAuthorizationPolling(enabled: boolean, reload: () => Promise<void>) {
  const snapshot = useRef({ error: null as string | null });
  const check = useEffectEvent(async (onChange: () => void) => {
    try {
      await reload();
      snapshot.current = { error: null };
    } catch {
      snapshot.current = {
        error: "Unable to check the connection. Return to Tofu and try again.",
      };
    }
    onChange();
  });
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!enabled) {
        return () => {
          // Waiting for authorization is disabled; nothing is polling.
        };
      }
      let active = true;
      const poll = async () => {
        await check(onChange);
        if (active) {
          timer = setTimeout(poll, 1000);
        }
      };
      let timer = setTimeout(poll, 1000);
      return () => {
        active = false;
        clearTimeout(timer);
      };
    },
    [enabled],
  );
  const { error } = useSyncExternalStore(
    subscribe,
    () => snapshot.current,
    () => snapshot.current,
  );
  return enabled ? error : null;
}
