import { Form } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { CheckIcon, LoaderCircleIcon, SearchIcon, XIcon, ZapIcon } from "lucide-react";
import { useId, useState } from "react";

import type {
  AutomationDraft,
  AutomationRule,
  AutomationState,
} from "@/api/modules/automation/model";
import type { LiveState } from "@/api/modules/torrents/helpers/projection";
import { useAsyncAction } from "@/hooks/use-async-action";
import { useAutomationDraftForm } from "@/hooks/use-automation-draft-form";
import { api } from "@/lib/client";
import { useRefresh } from "@/lib/navigation";

import { ActionTooltip } from "../action-tooltip";
import { OptionSelect } from "../option-select";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "../ui/field";
import { Input } from "../ui/input";
import { sourceNames } from "./automation-fields";
import { ReleaseLine } from "./automation-inbox";
import { mutations } from "./automation-section";
import { CompactAutomationFields } from "./compact-automation-fields";

export function AutomationEditor({
  initialDraft,
  rule,
  state,
  destinations,
  onSaved,
  close,
}: {
  initialDraft: AutomationDraft;
  rule?: AutomationRule;
  state: AutomationState;
  destinations: NonNullable<LiveState["host"]>["destinations"];
  onSaved: (rule: AutomationRule) => void;
  close: () => void;
}) {
  const prefix = useId();
  const refresh = useRefresh();
  const {
    form,
    draft,
    setDraft,
    validatedDraft,
    error: validationError,
  } = useAutomationDraftForm(initialDraft);
  const { busy, error: actionError, action } = useAsyncAction("Unable to save automation");
  const create = useMutation(mutations.createRule);
  const update = useMutation(mutations.updateRule);
  const run = useMutation((id: string) => api.automations({ id }).run.post());
  const previewRule = useMutation(api.automations.preview.post);
  const [savedId, setSavedId] = useState(rule?.id);
  const [preview, setPreview] = useState<Awaited<ReturnType<typeof previewRule.mutateAsync>>>(null);
  const [episodeFiltering, setEpisodeFiltering] = useState(
    initialDraft.season !== null || (initialDraft.afterEpisode ?? 0) > 0,
  );
  if (!draft) {
    return null;
  }
  const change = (value: AutomationDraft) => {
    setDraft(value);
    setPreview(null);
  };
  const error = actionError ?? validationError;
  const availableSources = state.plugins.some(
    (plugin) => plugin.enabled && draft.sources.includes(plugin.id),
  );
  return (
    <section
      aria-labelledby={`${prefix}-heading`}
      className="automation-editor border-border bg-card min-w-0 rounded-[12px] border p-5 [&>[data-slot=alert]]:my-4"
    >
      <header className="notification-automation-heading [&>svg]:text-primary flex items-center gap-[9px] [&_h4]:text-[13px] [&_h4]:font-semibold [&>[data-slot=button]:last-child]:ml-auto [&>[data-slot=tooltip-trigger]:last-child]:ml-auto [&>svg]:size-4">
        <ZapIcon aria-hidden="true" />
        <h4 id={`${prefix}-heading`}>{savedId ? "Edit automation" : "New automation"}</h4>
        <ActionTooltip>
          <Button
            aria-label="Close automation settings"
            disabled={busy}
            onClick={close}
            size="icon-sm"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </ActionTooltip>
      </header>
      <p className="text-muted-foreground mt-2 mb-[18px] text-[12px] leading-[1.6]">
        Follow matching releases with your preferred formats and sources.
      </p>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      {availableSources ? null : (
        <Alert>
          <AlertDescription>
            No selected source is enabled. Choose an enabled source in Advanced preferences or
            enable one in Plugins.
          </AlertDescription>
        </Alert>
      )}
      <Form
        of={form}
        onSubmit={({ draft: validated }) => {
          if (!validated) {
            return;
          }
          action(async () => {
            const saved = savedId
              ? await update.mutateAsync(savedId, validated)
              : await create.mutateAsync(validated);
            if (!(saved && "id" in saved)) {
              return;
            }
            // A failed first check must never turn a retry into a second rule.
            setSavedId(saved.id);
            if (saved.enabled) {
              const checked = await run.mutateAsync(saved.id);
              const checkedRule = checked?.automations.find((item) => item.id === saved.id);
              if (checkedRule?.error) {
                throw new Error(
                  `Automation saved, but the first check failed: ${checkedRule.error}`,
                );
              }
            }
            await refresh();
            onSaved(saved);
          });
        }}
      >
        <fieldset className="min-w-0" disabled={busy}>
          <Field className="mb-[18px]">
            <FieldLabel htmlFor={`${prefix}-query`}>Search query</FieldLabel>
            <Input
              id={`${prefix}-query`}
              maxLength={draft.matchMode === "pattern" ? 256 : 500}
              onChange={(event) =>
                change({
                  ...draft,
                  aliases: [],
                  query: event.target.value,
                  title: event.target.value,
                })
              }
              placeholder="A title or release pattern"
              required
              value={draft.title}
            />
            <FieldDescription>
              {draft.matchMode === "pattern"
                ? "Matches the release name using a regular expression."
                : "Matches the extracted title. Adjust matching in Advanced preferences."}
            </FieldDescription>
          </Field>
          <CompactAutomationFields
            advanced={
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor={`${prefix}-matching`}>Matching</FieldLabel>
                  <OptionSelect
                    disabled={busy}
                    id={`${prefix}-matching`}
                    onValueChange={(value) =>
                      change({ ...draft, matchMode: value === "pattern" ? "pattern" : "exact" })
                    }
                    options={[
                      { label: "Exact title", value: "exact" },
                      { label: "Release name pattern", value: "pattern" },
                    ]}
                    value={draft.matchMode}
                  />
                </Field>
                <Field orientation="horizontal">
                  <Checkbox
                    checked={draft.enabled}
                    id={`${prefix}-enabled`}
                    onCheckedChange={(checked) => change({ ...draft, enabled: checked === true })}
                  />
                  <FieldLabel htmlFor={`${prefix}-enabled`}>Enable this automation</FieldLabel>
                </Field>
              </FieldGroup>
            }
            busy={busy}
            destinations={destinations}
            draft={draft}
            onChange={change}
            prefix={prefix}
            sources={state.plugins.filter((plugin) => plugin.id !== "anilist")}
          >
            <Field
              className="mt-5 items-start [&_[data-slot=checkbox]]:mt-0.5"
              orientation="horizontal"
            >
              <Checkbox
                checked={episodeFiltering}
                id={`${prefix}-episode-filtering`}
                onCheckedChange={(checked) => {
                  setEpisodeFiltering(checked === true);
                  change({ ...draft, afterEpisode: 0, season: null });
                }}
              />
              <div>
                <FieldLabel htmlFor={`${prefix}-episode-filtering`}>Episode filtering</FieldLabel>
                <FieldDescription>
                  Optionally choose a season and the first episode to download.
                </FieldDescription>
              </div>
            </Field>
            {episodeFiltering ? (
              <FieldGroup className="mt-4 grid grid-cols-2 gap-3.5">
                <Field>
                  <FieldLabel htmlFor={`${prefix}-season`}>Season</FieldLabel>
                  <Input
                    id={`${prefix}-season`}
                    max={1000}
                    min={0}
                    onChange={(event) =>
                      change({
                        ...draft,
                        season: event.target.value ? Number(event.target.value) : null,
                      })
                    }
                    placeholder="All seasons"
                    type="number"
                    value={draft.season ?? ""}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${prefix}-episode`}>First episode</FieldLabel>
                  <Input
                    id={`${prefix}-episode`}
                    max={10_001}
                    min={1}
                    onChange={(event) =>
                      change({ ...draft, afterEpisode: Number(event.target.value) - 1 })
                    }
                    required
                    type="number"
                    value={(draft.afterEpisode ?? 0) + 1}
                  />
                </Field>
                <p className="text-muted-foreground col-span-full text-[11px] leading-[1.6]">
                  {draft.season === null ? "All seasons" : `Season ${draft.season} only`} · Episode{" "}
                  {(draft.afterEpisode ?? 0) + 1} onwards
                  {draft.season === null ? " in each season" : ""}. Earlier episodes are excluded.
                </p>
              </FieldGroup>
            ) : null}
            <Field
              className="mt-5 items-start [&_[data-slot=checkbox]]:mt-0.5"
              orientation="horizontal"
            >
              <Checkbox
                checked={draft.includeExisting}
                disabled={busy || Boolean(savedId)}
                id={`${prefix}-existing`}
                onCheckedChange={(checked) =>
                  change({ ...draft, includeExisting: checked === true })
                }
              />
              <div>
                <FieldLabel htmlFor={`${prefix}-existing`}>Include existing releases</FieldLabel>
                <FieldDescription>
                  {savedId
                    ? "Set when the rule is created. Previously skipped releases stay skipped."
                    : "Include matches already available, then watch for new releases."}
                </FieldDescription>
              </div>
            </Field>
          </CompactAutomationFields>
        </fieldset>
        <footer className="mt-[22px] flex flex-wrap items-center justify-between gap-3">
          <Button
            disabled={busy || !draft.title.trim()}
            onClick={() =>
              action(async () => {
                const validated = await validatedDraft();
                if (validated) {
                  const result = await previewRule.mutateAsync(validated);
                  if (result) {
                    setPreview(result);
                  }
                }
              })
            }
            size="sm"
            variant="ghost"
          >
            <SearchIcon data-icon="inline-start" />
            Preview matches
          </Button>
          <Button
            disabled={busy || !draft.title.trim() || !draft.sources.length || !destinations.length}
            type="submit"
          >
            {busy ? (
              <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
            ) : savedId ? (
              <CheckIcon data-icon="inline-start" />
            ) : (
              <ZapIcon data-icon="inline-start" />
            )}
            {savedId
              ? "Save changes"
              : draft.enabled
                ? "Enable automation"
                : "Create paused automation"}
          </Button>
        </footer>
      </Form>
      {preview ? (
        <div
          aria-live="polite"
          className="my-4 flex flex-col gap-2 [&_h4]:text-[12.5px] [&_h4]:font-[650]"
        >
          <h4>{preview.candidates.length} releases found right now</h4>
          {preview.errors.map((item) => (
            <Alert key={item.sourceId}>
              <AlertDescription>
                {sourceNames[item.sourceId] ?? item.sourceId}: {item.message}
              </AlertDescription>
            </Alert>
          ))}
          {preview.candidates.map((candidate) => (
            <div
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 border-b border-(--line-soft) px-3.5 py-3 data-[accepted=false]:opacity-60"
              data-accepted={!(candidate.reason || candidate.uncertain)}
              key={`${candidate.release.sourceId}:${candidate.release.id}`}
            >
              <ReleaseLine release={candidate.release} />
              <Badge variant="outline">
                {candidate.reason ?? (candidate.uncertain ? "Would ask you" : "Would download")}
              </Badge>
            </div>
          ))}
          {preview.candidates.length ? null : (
            <p className="text-muted-foreground text-[12px] leading-normal">
              Nothing matches yet. The rule keeps checking for new releases.
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}
