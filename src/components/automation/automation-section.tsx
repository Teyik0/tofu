import type { ZapIcon } from "lucide-react";
import {
  CheckIcon,
  InboxIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import type { ReactNode } from "react";

import type {
  AutomationDraft,
  AutomationRule,
  AutomationState,
} from "../../api/modules/automation/model";
import type { LiveState } from "../../api/modules/torrents/projection";
import { createAutomationMutations } from "../../lib/automation-mutations";
import { api } from "../../lib/client";
import { ActionTooltip } from "../action-tooltip";
import { relative } from "../format";
import { OptionSelect } from "../option-select";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { Field, FieldLabel } from "../ui/field";
import { TabsContent } from "../ui/tabs";
import type { AutomationSection } from "./automation-center";
import { sourceNames } from "./automation-fields";

export const mutations = createAutomationMutations(api);
const ruleStatuses: Record<AutomationRule["status"], string> = {
  active: "Active",
  error: "Needs attention",
  paused: "Paused",
  running: "Checking…",
  "source-disabled": "Plugin disabled",
};

export function QuietEmpty({
  title,
  description,
  icon: Glyph,
  children,
}: {
  title: string;
  description: ReactNode;
  icon: typeof ZapIcon;
  children?: ReactNode;
}) {
  return (
    <Empty className="rounded-[12px] border border-dashed border-(--line) px-4 py-9">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Glyph />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {children}
    </Empty>
  );
}

export function SectionHeading({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children?: ReactNode;
}) {
  return (
    <div className="[&_p]:text-muted-foreground flex items-start justify-between gap-4 [&_h3]:text-[17px] [&_h3]:font-[650] [&_h3]:tracking-[-0.01em] [&_p]:mt-1 [&_p]:max-w-[62ch] [&_p]:text-[12.5px] [&_p]:leading-normal">
      <div>
        <h3>{title}</h3>
        <p>{description}</p>
      </div>
      {children}
    </div>
  );
}

export function ruleDraft(rule: AutomationRule): AutomationDraft {
  return {
    afterEpisode: rule.afterEpisode,
    aliases: rule.aliases,
    anilistId: rule.anilistId,
    automatic: rule.automatic,
    codecs: rule.codecs,
    deleteReplacedFiles: rule.deleteReplacedFiles,
    destinationId: rule.destinationId,
    enabled: rule.enabled,
    episodeCount: rule.episodeCount,
    excludePacks: rule.excludePacks,
    includeExisting: rule.includeExisting,
    intervalMinutes: rule.intervalMinutes,
    languages: rule.languages,
    matchMode: rule.matchMode,
    paused: rule.paused,
    priority: rule.priority,
    query: rule.query,
    resolutions: rule.resolutions,
    season: rule.season,
    sources: rule.sources,
    title: rule.title,
    waitMinutes: rule.waitMinutes,
  };
}

export function RuleCard({
  rule,
  pending,
  busy,
  now,
  run,
  edit,
  toggle,
  remove,
  openInbox,
}: {
  rule: AutomationRule;
  pending: number;
  busy: boolean;
  now: number;
  run: () => void;
  edit: () => void;
  toggle: () => void;
  remove: () => void;
  openInbox: () => void;
}) {
  return (
    <article
      className="group/rule flex flex-col gap-3 rounded-[12px] border border-(--line) bg-(--panel) p-4"
      data-rule-status={rule.status}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className="group-data-[rule-status=error]/rule:bg-destructive group-data-[rule-status=paused]/rule:bg-muted-foreground group-data-[rule-status=source-disabled]/rule:bg-destructive mt-1.5 size-2 shrink-0 rounded-full bg-(--inbound)"
        />
        <div className="min-w-0 flex-1">
          <strong className="block truncate text-[14px] font-[650]" title={rule.title}>
            {rule.title}
          </strong>
          {rule.query && rule.query !== rule.title ? (
            <p className="text-muted-foreground mt-[3px] text-[12px] wrap-anywhere">{rule.query}</p>
          ) : null}
        </div>
        <Badge variant="outline">{ruleStatuses[rule.status]}</Badge>
      </div>
      <ul className="[&_li]:bg-muted m-0 flex list-none flex-wrap gap-1.5 p-0 [&_li]:rounded-full [&_li]:px-[9px] [&_li]:py-[3px] [&_li]:text-[11.5px] [&_li]:text-(--text-secondary)">
        <li>{rule.languages.join(" → ") || "Any language"}</li>
        <li>{rule.resolutions.join(" → ") || "Any resolution"}</li>
        <li>
          {rule.sources
            .map((id) => sourceNames[id] ?? (id.startsWith("rss.") ? "RSS feed" : id))
            .join(" → ")}
        </li>
        {rule.season === null ? null : <li>Season {rule.season}</li>}
        <li>{rule.includeExisting ? "Includes existing releases" : "New releases only"}</li>
        <li>{rule.automatic ? "Downloads automatically" : "Asks before downloading"}</li>
        {rule.waitMinutes > 0 ? <li>Waits {rule.waitMinutes} min for better</li> : null}
      </ul>
      {pending > 0 ? (
        <button
          className="inline-flex items-center gap-[7px] self-start rounded-[8px] border-0 bg-(--outbound-soft) px-2.5 py-[5px] text-[12px] font-[550] text-(--outbound) [&_svg]:size-3.5"
          onClick={openInbox}
          type="button"
        >
          <InboxIcon aria-hidden="true" />
          {pending} release{pending > 1 ? "s" : ""} waiting in the Inbox
        </button>
      ) : null}
      {rule.error !== null && (
        <Alert>
          <AlertDescription>{rule.error}</AlertDescription>
        </Alert>
      )}
      <footer className="text-muted-foreground flex items-center justify-between gap-3 border-t border-(--line-soft) pt-2.5 text-[11.5px] max-[600px]:flex-col max-[600px]:items-stretch">
        <span>
          {rule.lastRunAt ? `Checked ${relative(rule.lastRunAt, now)}` : "Not checked yet"}
          {rule.enabled && rule.nextRunAt
            ? ` · next ${relative(Math.max(rule.nextRunAt, now), now)}`
            : ""}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <Button disabled={busy || !rule.enabled} onClick={run} size="sm" variant="outline">
            <RefreshCwIcon data-icon="inline-start" />
            Check now
          </Button>
          <ActionTooltip>
            <Button aria-label={`Edit ${rule.title}`} onClick={edit} size="icon-sm" variant="ghost">
              <PencilIcon />
            </Button>
          </ActionTooltip>
          <ActionTooltip>
            <Button
              aria-label={`${rule.enabled ? "Pause" : "Resume"} ${rule.title}`}
              disabled={busy}
              onClick={toggle}
              size="icon-sm"
              variant="ghost"
            >
              {rule.enabled ? <PauseIcon /> : <PlayIcon />}
            </Button>
          </ActionTooltip>
          <ActionTooltip>
            <Button
              aria-label={`Delete the automation ${rule.title}`}
              className="text-destructive hover:text-destructive aria-expanded:text-destructive"
              disabled={busy}
              onClick={remove}
              size="icon-sm"
              variant="ghost"
            >
              <Trash2Icon />
            </Button>
          </ActionTooltip>
        </div>
      </footer>
    </article>
  );
}

export interface AutomationPanelProps {
  dashboard: LiveState;
  onTarget: (value: string) => void;
  setTab: (value: AutomationSection) => void;
  state: AutomationState;
  target: string;
}

export async function reloadAutomations() {
  const { error } = await api.automation.get();
  if (error) {
    throw new Error("Unable to load automations");
  }
}

function AutomationThread({
  dashboard,
  target,
  disabled,
  onChange,
}: {
  dashboard: LiveState;
  target: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const destination = (dashboard.host?.destinations ?? []).find((item) => item.id === target);
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-3.5 border-b border-(--line) py-3.5 pr-14 pl-6 max-[860px]:px-4 max-[860px]:py-3">
      <Field
        className="w-auto shrink-0 items-center [&_[data-slot=select-trigger]]:min-w-[180px]"
        orientation="horizontal"
      >
        <FieldLabel htmlFor="automation-destination">Thread</FieldLabel>
        <OptionSelect
          disabled={disabled}
          id="automation-destination"
          onValueChange={onChange}
          options={(dashboard.host?.destinations ?? []).map((item) => ({
            label: item.name,
            value: item.id,
          }))}
          value={target}
        />
      </Field>
      <span
        className="text-muted-foreground min-w-0 truncate font-mono text-[11.5px] max-[600px]:hidden"
        title={destination?.downloadPath}
      >
        {destination?.downloadPath}
      </span>
    </div>
  );
}

export function AutomationSectionPanel({
  value,
  thread,
  error,
  notice,
  children,
}: {
  value: AutomationSection;
  thread?: Parameters<typeof AutomationThread>[0];
  error?: string | null;
  notice?: string | null;
  children: ReactNode;
}) {
  return (
    <TabsContent className="min-h-0 flex-1 flex-col [&:not([hidden])]:flex" value={value}>
      {thread ? <AutomationThread {...thread} /> : null}
      <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-6 pt-[22px] pb-7 max-[860px]:p-4 [&_[data-slot=tabs-content]]:flex [&_[data-slot=tabs-content]]:flex-col [&_[data-slot=tabs-content]]:gap-4 [&_[data-slot=tabs-content][hidden]]:hidden">
        {error ? (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : null}
        {notice ? (
          <Alert>
            <CheckIcon />
            <AlertDescription>{notice}</AlertDescription>
          </Alert>
        ) : null}
        {children}
      </div>
    </TabsContent>
  );
}
