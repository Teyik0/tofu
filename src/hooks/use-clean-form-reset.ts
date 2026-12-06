import { useState } from "react";

/**
 * Follows a server value while the form is clean: when the value or the dirty state changes during
 * render, a clean form is offered the chance to reset. Dirty forms keep the user's edits.
 */
export function useCleanFormReset(value: unknown, dirty: boolean, resetClean: () => void) {
  const [seen, setSeen] = useState({ dirty, value });
  if (seen.dirty !== dirty || seen.value !== value) {
    setSeen({ dirty, value });
    if (!dirty) {
      resetClean();
    }
  }
}
