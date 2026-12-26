import { useMutation } from "@teyik0/furin/client";
import { PlusIcon, RefreshCwIcon, ZapIcon } from "lucide-react";
import { useState } from "react";

import { interpretLocally, ruleDraft } from "../../api/modules/automation/helpers/rules";
import type { AutomationDraft, AutomationRule } from "../../api/modules/automation/model";
import { useAsyncAction } from "../../hooks/use-async-action";
import { useNow } from "../../hooks/use-now";
import { api } from "../../lib/client";
import { useRefresh } from "../../lib/navigation";
import { Button } from "../ui/button";
import { AutomationEditor } from "./automation-editor";
import { isPending } from "./automation-inbox";
import type { AutomationPanelProps } from "./automation-section";
import {
  AutomationSectionPanel,
  mutations,
  QuietEmpty,
  reloadAutomations as reload,
  RuleCard,
  SectionHeading,
} from "./automation-section";

export function AutomationRules({
  state,
  dashboard,
  target,
  onTarget,
  setTab,
}: AutomationPanelProps) {
  const refresh = useRefresh();
  const updateRule = useMutation(mutations.updateRule);
  const deleteRule = useMutation(mutations.deleteRule);
  const runRule = useMutation((id: string) => api.automations({ id }).run.post());
  const [editor, setEditor] = useState<{ draft: AutomationDraft; rule?: AutomationRule } | null>(
    null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, error, action } = useAsyncAction("Unable to update automation");
  const now = useNow(30_000);
  const destination = (dashboard.host?.destinations ?? []).find((item) => item.id === target);
  const rules = state.automations.filter((rule) => rule.destinationId === target);
  const pending = state.decisions.filter(isPending);
  const reset = () => {
    setEditor(null);
    setNotice(null);
  };
  return (
    <AutomationSectionPanel
      error={error}
      notice={notice}
      thread={{
        dashboard,
        disabled: busy,
        onChange: (value) => {
          reset();
          onTarget(value);
        },
        target,
      }}
      value="rules"
    >
      <div className="flex min-w-0 flex-col gap-4">
        <SectionHeading
          description="Follow a title or release pattern with your preferred sources."
          title="Automate anything"
        >
          <Button
            disabled={busy}
            onClick={() => {
              setNotice(null);
              setEditor({
                draft: {
                  ...interpretLocally("", target, state.preferences),
                  includeExisting: true,
                },
              });
            }}
          >
            <PlusIcon data-icon="inline-start" />
            New automation
          </Button>
        </SectionHeading>
        {editor ? (
          <AutomationEditor
            close={reset}
            destinations={dashboard.host?.destinations ?? []}
            initialDraft={editor.draft}
            key={editor.rule?.id ?? `new:${target}`}
            onSaved={(rule) => {
              setEditor(null);
              onTarget(rule.destinationId);
              setNotice(
                rule.enabled
                  ? "Automation saved and checked once."
                  : "Automation saved and paused.",
              );
            }}
            rule={editor.rule}
            state={state}
          />
        ) : null}
        <div className="mt-1.5 flex items-center justify-between gap-3">
          <h3 className="text-[13px] font-[650]">
            Rules in {destination?.name ?? "this thread"}{" "}
            <span className="text-muted-foreground ml-1.5 font-medium tabular-nums">
              {rules.length}
            </span>
          </h3>
          <Button disabled={busy} onClick={() => action(reload)} size="sm" variant="ghost">
            <RefreshCwIcon data-icon="inline-start" />
            Refresh
          </Button>
        </div>
        {rules.map((rule) => (
          <RuleCard
            busy={busy || rule.id.startsWith("pending:")}
            edit={() => setEditor({ draft: ruleDraft(rule), rule })}
            key={rule.id}
            now={now}
            openInbox={() => setTab("inbox")}
            pending={pending.filter((decision) => decision.automationId === rule.id).length}
            remove={() =>
              action(async () => {
                await deleteRule.mutateAsync(rule.id);
                if (editor?.rule?.id === rule.id) {
                  reset();
                }
              })
            }
            rule={rule}
            run={() =>
              action(async () => {
                await runRule.mutateAsync(rule.id);
                await reload();
                await refresh();
              })
            }
            toggle={() =>
              action(() =>
                updateRule.mutateAsync(rule.id, { ...ruleDraft(rule), enabled: !rule.enabled }),
              )
            }
          />
        ))}
        {!(rules.length || editor) && (
          <QuietEmpty
            description="Create an automation to follow matching releases from your sources."
            icon={ZapIcon}
            title="No rules in this thread yet"
          />
        )}
      </div>
    </AutomationSectionPanel>
  );
}
