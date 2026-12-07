import { useCallback, useEffectEvent } from "react";

/**
 * Returns a ref callback that runs `load` while its element is attached and again whenever one of
 * `keys` changes. Detaching the element or changing a key aborts the signal of the previous run.
 * `keys` must keep the same length across renders, like any React dependency list.
 */
export function useMountedLoad<E extends Element>(
  keys: readonly unknown[],
  load: (signal: AbortSignal, node: E) => Promise<void> | void,
) {
  const run = useEffectEvent(load);
  return useCallback(
    (node: E | null) => {
      if (node === null) {
        return;
      }
      const controller = new AbortController();
      void run(controller.signal, node);
      return () => controller.abort();
    },
    // biome-ignore lint/correctness/useExhaustiveDependencies: The caller's keys are the dependency list; `run` always sees the latest `load`.
    keys,
  );
}
