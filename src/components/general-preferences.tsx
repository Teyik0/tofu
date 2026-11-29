import { Form, getDeepError, reset } from "@formisch/react";
import { useMutation, useQuery } from "@teyik0/furin/client";
import { CheckIcon, LoaderCircleIcon } from "lucide-react";
import { useState } from "react";

import type { AutomationPreferences } from "../api/modules/automation/model";
import { usePreferencesForm } from "../hooks/use-preferences-form";
import { createAutomationMutations } from "../lib/automation-mutations";
import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import { PreferenceFields } from "./automation/automation-fields";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { FieldSet } from "./ui/field";

const mutations = createAutomationMutations(api);

export function GeneralPreferences({
  initialPreferences,
}: {
  initialPreferences: AutomationPreferences;
}) {
  const { data: live } = useQuery(api.automation.get.live());
  const savePreferences = useMutation(mutations.savePreferences);
  const [saved, setSaved] = useState(false);
  const preferences = live && "preferences" in live ? live.preferences : initialPreferences;
  const { form, value, setValue } = usePreferencesForm(preferences);
  const dirty = form.isDirty;
  const busy = form.isSubmitting;
  const [serverError, setError] = useState<string | null>(null);
  const error = getDeepError(form) ?? serverError;
  const save = async (next: AutomationPreferences) => {
    if (!dirty) {
      return;
    }
    setSaved(false);
    setError(null);
    try {
      const confirmed = await savePreferences.mutateAsync(next);
      reset(form, { initialInput: confirmed && "sources" in confirmed ? confirmed : next });
      setSaved(true);
    } catch (cause) {
      setError(errorMessage(cause, "Unable to save preferences"));
    }
  };

  return (
    <Form
      className="[&_[data-slot=field-legend]]:text-foreground! flex min-w-0 flex-col gap-4 [&_[data-slot=field-legend]]:mb-2! [&_[data-slot=field-legend]]:pl-0!"
      id="preferences-form"
      of={form}
      onSubmit={save}
    >
      <header className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-[17px]">General preferences</h2>
          <p className="text-muted-foreground mt-1 max-w-[62ch] text-[12.5px] leading-normal">
            New rules and AniList tracking start from these settings. Existing rules keep their own;
            edit a rule to change it.
          </p>
        </div>
      </header>
      {error && !busy ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <FieldSet
        aria-label="General preferences"
        className="flex flex-col gap-3.5 [&>section:first-child]:border-t-0 [&>section:first-child]:pt-0"
        disabled={busy}
      >
        <PreferenceFields
          idPrefix="preferences"
          onChange={(next) => {
            setValue(next);
            setSaved(false);
          }}
          sources={live?.plugins.filter((plugin) => plugin.id !== "anilist")}
          value={value}
        />
      </FieldSet>
      <footer className="sticky bottom-0 -mb-3.5 flex flex-wrap items-center justify-end gap-2 bg-[linear-gradient(transparent,var(--background)_30%)] py-3.5">
        <p
          aria-live="polite"
          className="text-muted-foreground mr-auto min-h-5 flex-1 text-[12px]"
          id="preferences-feedback"
          role="status"
        >
          {saved
            ? "Preferences saved. New rules will start from them."
            : dirty
              ? "Unsaved changes"
              : null}
        </p>
        <Button
          disabled={busy || !dirty}
          onClick={() => {
            reset(form, { initialInput: preferences });
            setSaved(false);
          }}
          type="button"
          variant="ghost"
        >
          Discard changes
        </Button>
        <Button disabled={busy || !dirty || !value.sources.length} type="submit">
          {busy ? (
            <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
          ) : (
            <CheckIcon data-icon="inline-start" />
          )}
          {busy ? "Saving…" : "Save preferences"}
        </Button>
      </footer>
    </Form>
  );
}
