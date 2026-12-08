import { Form } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { Link } from "@teyik0/furin/link";
import { CheckIcon, LoaderCircleIcon, XIcon, ZapIcon } from "lucide-react";
import { useId } from "react";

import type { AniListEntry, AniListMedia } from "@/api/modules/anilist/helpers/types";
import { interpretLocally, ruleDraft } from "@/api/modules/automation/helpers/rules";
import type {
  AutomationDraft,
  AutomationRule,
  AutomationState,
} from "@/api/modules/automation/model";
import type { LiveState } from "@/api/modules/torrents/helpers/projection";
import { ActionTooltip } from "@/components/action-tooltip";
import { CompactAutomationFields } from "@/components/automation/compact-automation-fields";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { useAsyncAction } from "@/hooks/use-async-action";
import { useAutomationDraftForm } from "@/hooks/use-automation-draft-form";
import { api } from "@/lib/client";
import { useRefresh } from "@/lib/navigation";

const noteClass = "mt-2 mb-[18px] text-[12px] text-muted-foreground leading-[1.6]";

export function NotificationAutomation({
  entry,
  rule,
  automation,
  dashboard,
  close,
  id,
}: {
  entry: AniListMedia | AniListEntry;
  rule: AutomationRule | undefined;
  automation: AutomationState;
  dashboard: LiveState;
  close: () => void;
  id: string;
}) {
  const prefix = useId();
  const refresh = useRefresh();
  const { busy, error: actionError, action } = useAsyncAction("Unable to save anime automation");
  const save = useMutation((body: AutomationDraft) =>
    api.anilist.entries({ mediaId: entry.mediaId }).automation.put(body),
  );
  const addToList = useMutation(api.anilist.entries({ mediaId: entry.mediaId }).editor.put);
  const destinations = dashboard.host?.destinations ?? [];
  const listed = "progress" in entry;
  const {
    form,
    draft,
    setDraft,
    error: validationError,
  } = useAutomationDraftForm(
    rule ?? {
      ...interpretLocally(
        `Download "${entry.title}"`,
        destinations.find((destination) => destination.id === "default")?.id ??
          destinations[0]?.id ??
          "default",
        automation.preferences,
      ),
      afterEpisode: listed ? entry.progress : 0,
      aliases: entry.aliases,
      includeExisting: true,
      title: entry.title,
    },
  );
  if (!draft) {
    return null;
  }
  const error = actionError ?? validationError;
  const active = rule?.enabled === true;
  const SaveIcon = active ? CheckIcon : ZapIcon;
  let saveLabel = listed ? "Enable automation" : "Add to Watching & enable";
  if (active) {
    saveLabel = "Save changes";
  }
  const availableSources = automation.plugins.filter(
    (plugin) => plugin.enabled && draft.sources.includes(plugin.id),
  );

  return (
    <section
      aria-labelledby={`${prefix}-heading`}
      className="border-border border-t bg-[color-mix(in_srgb,var(--background)_45%,var(--card))] p-5 max-[581px]:p-4 [&_[data-slot=alert]]:my-3.5"
      id={id}
    >
      <div className="flex items-center gap-[9px]">
        <ZapIcon aria-hidden="true" className="text-primary size-4" />
        <h4 className="text-[13px] font-semibold" id={`${prefix}-heading`}>
          Automatic downloads
        </h4>
        <Badge variant="secondary">This anime</Badge>
        <ActionTooltip>
          <Button
            aria-label="Close automation settings"
            className="ml-auto"
            disabled={busy}
            onClick={close}
            size="icon-sm"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </ActionTooltip>
      </div>
      <p className={noteClass}>
        {rule
          ? "Update this anime’s rule. Its other preferences and download history are kept."
          : "Your default preferences, ready to use. Adjust only what this anime needs."}
      </p>
      {error || rule?.error ? (
        <Alert>
          <AlertDescription>{error ?? rule?.error}</AlertDescription>
        </Alert>
      ) : null}
      {listed ? null : (
        <p className={noteClass}>
          Enabling automation also adds this anime to your AniList Watching list.
        </p>
      )}
      {availableSources.length ? null : (
        <Alert>
          <AlertDescription>
            No selected source is enabled. Choose a source below or enable one in{" "}
            <Link to="/settings/plugins">Plugins</Link>.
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
            if (!listed) {
              await addToList.mutateAsync({ status: "CURRENT" });
            }
            await save.mutateAsync({ ...validated, enabled: true });
            await refresh();
            close();
          });
        }}
      >
        <CompactAutomationFields
          busy={busy}
          destinations={destinations}
          draft={draft}
          onChange={setDraft}
          prefix={prefix}
          sources={automation.plugins.filter((plugin) => plugin.id !== "anilist")}
        >
          <Field className="mt-5 items-start" orientation="horizontal">
            <Checkbox
              checked={draft.includeExisting}
              className="mt-0.5"
              disabled={busy || Boolean(rule)}
              id={`${prefix}-existing`}
              onCheckedChange={(checked) =>
                setDraft({ ...draft, includeExisting: checked === true })
              }
            />
            <div>
              <FieldLabel htmlFor={`${prefix}-existing`}>Include missing episodes</FieldLabel>
              <FieldDescription>
                {rule
                  ? "This choice applies when the rule is first created. Previously skipped releases stay skipped."
                  : "Also find releases already available when this rule is enabled. Your AniList progress is respected."}
              </FieldDescription>
            </div>
          </Field>
        </CompactAutomationFields>
        <div className="mt-[22px] flex flex-wrap items-center justify-between gap-3">
          {rule?.enabled ? (
            <Button
              disabled={busy}
              onClick={() =>
                action(async () => {
                  await save.mutateAsync({ ...ruleDraft(rule), enabled: false });
                  await refresh();
                  close();
                })
              }
              size="sm"
              variant="link"
            >
              Pause automation
            </Button>
          ) : (
            <p className="text-muted-foreground text-[11px]">
              One rule for this anime.
              <br />
              Applies across its notifications.
            </p>
          )}
          <Button disabled={busy || !draft.sources.length || !destinations.length} type="submit">
            {busy ? (
              <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
            ) : (
              <SaveIcon data-icon="inline-start" />
            )}
            {saveLabel}
          </Button>
        </div>
      </Form>
    </section>
  );
}
