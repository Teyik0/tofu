import { getDeepError, handleSubmit, reset, useField, useForm } from "@formisch/react";
import { useState } from "react";
import * as v from "valibot";

import { errorMessage } from "../lib/errors";

export function useAutosaveField<Output>(
  schema: v.GenericSchema<string, Output>,
  savedValue: string,
  onSave: (value: Output) => Promise<string>,
) {
  const form = useForm({
    initialInput: { value: savedValue },
    schema: v.object({ value: schema }),
  });
  const field = useField(form, { path: ["value"] });
  const [saveError, setSaveError] = useState<string | null>(null);
  const [lastSaved, setLastSaved] = useState(savedValue);
  if (savedValue !== lastSaved) {
    setLastSaved(savedValue);
    if ((!form.isDirty || field.input === savedValue) && !form.isSubmitting) {
      reset(form, { initialInput: { value: savedValue } });
    }
  }
  const save = handleSubmit(form, async ({ value }) => {
    const submitted = field.input;
    setSaveError(null);
    try {
      const confirmed = await onSave(value);
      reset(form, {
        initialInput: { value: confirmed },
        keepInput: field.input !== submitted,
      });
    } catch (cause) {
      setSaveError(errorMessage(cause, "Unable to save this setting"));
    }
  });
  const onBlur = () => {
    field.props.onBlur();
    if (form.isDirty && !form.isSubmitting) {
      void save();
    }
  };
  return { error: getDeepError(form) ?? saveError, field, onBlur };
}
