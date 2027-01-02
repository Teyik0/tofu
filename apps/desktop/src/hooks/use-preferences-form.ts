import { getInput, isDirty, reset, setInput, useForm } from "@formisch/react";

import type { AutomationPreferences } from "../api/modules/automation/model";
import { preferences as preferencesSchema } from "../api/modules/automation/model";
import { useCleanFormReset } from "./use-clean-form-reset";

export function usePreferencesForm(preferences: AutomationPreferences) {
  const form = useForm({ initialInput: preferences, schema: preferencesSchema });
  useCleanFormReset(preferences, isDirty(form), () => {
    if (JSON.stringify(getInput(form)) !== JSON.stringify(preferences)) {
      reset(form, { initialInput: preferences });
    }
  });

  // The editor initializes every field and always writes complete preference objects.
  const value = getInput(form) as AutomationPreferences;
  const setValue = (input: AutomationPreferences) => setInput(form, { input });
  return { form, setValue, value };
}
