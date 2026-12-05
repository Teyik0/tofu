import { useMutation } from "@teyik0/furin/client";
import { HistoryIcon, RefreshCwIcon } from "lucide-react";

import type { AutomationDecision } from "../../api/modules/automation/model";
import { useAsyncAction } from "../../hooks/use-async-action";
import { useNow } from "../../hooks/use-now";
import { api } from "../../lib/client";
import { useRefresh } from "../../lib/navigation";
import { QueriedAniListPanel } from "../anilist/panel";
import { relative } from "../format";
import { GeneralPreferences } from "../general-preferences";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { AutomationInbox, isPending, ReleaseLine } from "./automation-inbox";
import type { AutomationPanelProps } from "./automation-section";
import {
  AutomationSectionPanel,
  mutations,
  QuietEmpty,
  reloadAutomations as reload,
  SectionHeading,
} from "./automation-section";

export function AutomationInboxSection({ state, dashboard, setTab }: AutomationPanelProps) {
  const refresh = useRefresh();
  const ignoreDecision = useMutation(mutations.ignoreDecision);
  const approveDecision = useMutation((id: string) =>
    api["automation-decisions"]({ id }).approve.post(),
  );
  const { busy, error, action } = useAsyncAction("An error occurred");
  return (
    <AutomationSectionPanel error={error} value="inbox">
      <SectionHeading
        description="Every release Tofu is holding back, across all threads."
        title="Inbox"
      />
      <AutomationInbox
        approve={(decision) =>
          action(async () => {
            await approveDecision.mutateAsync(decision.id);
            await reload();
            await refresh();
          })
        }
        busy={busy}
        destinations={dashboard.host?.destinations ?? []}
        ignore={(decision) => action(() => ignoreDecision.mutateAsync(decision.id))}
        openRules={() => setTab("rules")}
        state={state}
      />
    </AutomationSectionPanel>
  );
}

export function AutomationAniListSection({
  state,
  dashboard,
  target,
  onTarget,
  setTab,
}: AutomationPanelProps) {
  const { busy, error, action } = useAsyncAction("Unable to update AniList");
  return (
    <AutomationSectionPanel
      error={error}
      thread={{ dashboard, disabled: busy, onChange: onTarget, target }}
      value="anilist"
    >
      <QueriedAniListPanel
        action={action}
        automations={state.automations}
        busy={busy}
        destinations={dashboard.host?.destinations ?? []}
        key={target}
        openPreferences={() => setTab("preferences")}
        plugin={state.plugins.find((plugin) => plugin.id === "anilist")}
        preferences={state.preferences}
        reloadPlugins={reload}
        sources={state.plugins.filter((source) => source.id !== "anilist")}
        target={target}
      />
    </AutomationSectionPanel>
  );
}

export function AutomationHistorySection({
  state,
  dashboard,
  target,
  onTarget,
}: AutomationPanelProps) {
  const { busy, error, action } = useAsyncAction("Unable to load automations");
  const now = useNow(30_000);
  const ruleIds = new Set(
    state.automations.filter((rule) => rule.destinationId === target).map((rule) => rule.id),
  );
  const history = state.decisions.filter(
    (decision) => !isPending(decision) && ruleIds.has(decision.automationId),
  );
  const decisionStatuses: Record<AutomationDecision["status"], string> = {
    added: "Added",
    adding: "Adding",
    error: "Could not be added",
    ignored: "Skipped",
    review: "Needs confirmation",
    waiting: "Waiting for a better version",
  };
  return (
    <AutomationSectionPanel
      error={error}
      thread={{ dashboard, disabled: busy, onChange: onTarget, target }}
      value="history"
    >
      <div className="flex min-w-0 flex-col gap-4">
        <SectionHeading
          description="What the rules of this thread downloaded or skipped. Pending releases live in the Inbox."
          title="History"
        >
          <Button disabled={busy} onClick={() => action(reload)} size="sm" variant="ghost">
            <RefreshCwIcon data-icon="inline-start" />
            Refresh
          </Button>
        </SectionHeading>
        {history.length ? (
          <div className="flex flex-col overflow-hidden rounded-[12px] border border-(--line) [&>:last-child]:border-b-0">
            {history.map((decision) => (
              <div
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 border-b border-(--line-soft) px-3.5 py-3 data-[decision=added]:[&_[data-slot=badge]]:border-[color-mix(in_srgb,var(--inbound)_40%,transparent)] data-[decision=added]:[&_[data-slot=badge]]:text-(--inbound)"
                data-decision={decision.status}
                key={decision.id}
              >
                <ReleaseLine release={decision.release} />
                <div className="text-muted-foreground flex flex-col items-end gap-1 text-[11px]">
                  <Badge variant="outline">{decisionStatuses[decision.status]}</Badge>
                  <span>{relative(decision.createdAt, now)}</span>
                </div>
                <p className="text-muted-foreground col-span-full text-[11.5px]">
                  {decision.reason}
                </p>
              </div>
            ))}
          </div>
        ) : (
          <QuietEmpty
            description="Downloaded and skipped releases will be listed here."
            icon={HistoryIcon}
            title="Nothing yet"
          />
        )}
      </div>
    </AutomationSectionPanel>
  );
}

export function AutomationPreferencesSection({ state }: AutomationPanelProps) {
  return (
    <AutomationSectionPanel value="preferences">
      <SectionHeading
        description="New rules and AniList tracking start from these settings. Existing rules keep their own; edit a rule to change it."
        title="General preferences"
      />
      <GeneralPreferences initialPreferences={state.preferences} />
    </AutomationSectionPanel>
  );
}
