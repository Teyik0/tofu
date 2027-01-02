import {
  AlertTriangleIcon,
  CheckIcon,
  CircleHelpIcon,
  HourglassIcon,
  InboxIcon,
  RefreshCwIcon,
} from "lucide-react";

import type { AutomationDecision, AutomationState } from "../../api/modules/automation/model";
import type { Destination } from "../../api/modules/destinations/model";
import type { FeedRelease } from "../../api/modules/discovery/model";
import { customSourceName } from "../../api/modules/plugins/model";
import { useNow } from "../../hooks/use-now";
import { bytes, relative } from "../format";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { sourceNames } from "./automation-fields";
import { QuietEmpty } from "./automation-section";

type PendingStatus = Extract<AutomationDecision["status"], "review" | "waiting" | "error">;
export const isPending = (
  decision: AutomationDecision,
): decision is AutomationDecision & { status: PendingStatus } =>
  ["review", "error", "waiting"].includes(decision.status);

export function ReleaseLine({ release }: { release: FeedRelease }) {
  return (
    <div className="min-w-0">
      <strong
        className="block text-[12.5px] leading-[1.45] font-semibold wrap-anywhere"
        title={release.title}
      >
        {release.title}
      </strong>
      <div className="text-muted-foreground mt-[5px] flex flex-wrap items-center gap-2 text-[11.5px] tabular-nums">
        <Badge variant="outline">
          {sourceNames[release.sourceId] ?? customSourceName(release.sourceId)}
        </Badge>
        <span>{release.language ?? "—"}</span>
        <span>{release.resolution ?? "—"}</span>
        {release.codec ? <span>{release.codec}</span> : null}
        <span>{bytes(release.size)}</span>
        <span>{release.seeders === null ? "—" : release.seeders} sources</span>
      </div>
    </div>
  );
}

const groups: {
  status: PendingStatus;
  title: string;
  description: string;
  icon: typeof HourglassIcon;
}[] = [
  {
    description: "Nothing downloads until you choose.",
    icon: CircleHelpIcon,
    status: "review",
    title: "Needs your confirmation",
  },
  {
    description: "Tofu could not add these torrents and retries on each check.",
    icon: AlertTriangleIcon,
    status: "error",
    title: "Could not be added",
  },
  {
    description:
      "A fallback version was found. Tofu keeps looking for one that better matches your priorities, then downloads the best version automatically.",
    icon: HourglassIcon,
    status: "waiting",
    title: "Waiting for a better version",
  },
];

function explain(decision: AutomationDecision, now: number) {
  if (decision.status === "waiting") {
    return `Not your first choice. Downloads ${relative(decision.deadline, now)} unless a better version appears.`;
  }
  if (decision.status === "error") {
    return decision.reason;
  }
  return "This rule asks before downloading.";
}

export function AutomationInbox({
  state,
  destinations,
  busy,
  approve,
  ignore,
  openRules,
}: {
  state: AutomationState;
  destinations: Destination[];
  busy: boolean;
  approve: (decision: AutomationDecision) => void;
  ignore: (decision: AutomationDecision) => void;
  openRules: () => void;
}) {
  const now = useNow(30_000);
  const pending = state.decisions.filter(isPending);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ol
        aria-label="How automations work"
        className="[&_b]:bg-accent [&_b]:text-accent-foreground [&_li]:text-muted-foreground [&_strong]:text-foreground m-0 grid list-none grid-cols-4 gap-px overflow-hidden rounded-[12px] border border-(--line) bg-(--line) p-0 max-[860px]:grid-cols-2 max-[600px]:grid-cols-[minmax(0,1fr)] [&_b]:grid [&_b]:size-5 [&_b]:shrink-0 [&_b]:place-items-center [&_b]:rounded-full [&_b]:text-[11px] [&_li]:flex [&_li]:gap-2.5 [&_li]:bg-(--panel) [&_li]:px-3.5 [&_li]:py-3 [&_li]:text-[11.5px] [&_li]:leading-[1.45] [&_strong]:mb-0.5 [&_strong]:block [&_strong]:text-[12.5px]"
      >
        {[
          ["Check", "Rules search your sources on a schedule."],
          ["Decide", "The ideal match downloads; others wait here."],
          ["Download", "Added to the rule’s thread folder."],
          ["Upgrade", "A better version later replaces the old one."],
        ].map(([title, text], index) => (
          <li key={title}>
            <b>{index + 1}</b>
            <span>
              <strong>{title}</strong>
              {text}
            </span>
          </li>
        ))}
      </ol>
      {pending.length === 0 ? (
        <QuietEmpty
          description="Releases that need a confirmation, failed to add, or wait for a better version appear here."
          icon={InboxIcon}
          title="Nothing is waiting for you"
        >
          <Button onClick={openRules} variant="outline">
            Manage rules
          </Button>
        </QuietEmpty>
      ) : (
        groups.map((group) => {
          const items = pending
            .filter((decision) => decision.status === group.status)
            .sort((a, b) => (a.deadline ?? a.createdAt) - (b.deadline ?? b.createdAt));
          if (!items.length) {
            return null;
          }
          const Icon = group.icon;
          return (
            <section
              aria-label={group.title}
              className="flex flex-col gap-2.5 [--tone-soft:var(--outbound-soft)] [--tone:var(--outbound)] data-[status=error]:[--tone-soft:var(--danger-soft)] data-[status=error]:[--tone:var(--destructive)] data-[status=review]:[--tone-soft:var(--accent)] data-[status=review]:[--tone:var(--primary)]"
              data-status={group.status}
              key={group.status}
            >
              <header className="flex items-start gap-3">
                <Icon
                  aria-hidden="true"
                  className="size-[30px] shrink-0 rounded-[9px] bg-(--tone-soft) p-[7px] text-(--tone)"
                />
                <div>
                  <h3 className="text-[14px] font-[650]">
                    {group.title}{" "}
                    <span className="ml-1.5 text-(--tone) tabular-nums">{items.length}</span>
                  </h3>
                  <p className="text-muted-foreground mt-0.5 text-[12px] leading-normal">
                    {group.description}
                  </p>
                </div>
              </header>
              {items.map((decision) => {
                const rule = state.automations.find((item) => item.id === decision.automationId);
                const thread = destinations.find((item) => item.id === rule?.destinationId);
                const source = state.plugins.find((item) => item.id === decision.release.sourceId);
                return (
                  <article
                    className="flex flex-col gap-2.5 rounded-[10px] border border-l-[3px] border-(--line) border-l-(--tone) bg-(--panel) px-4 py-3.5"
                    key={decision.id}
                  >
                    <div className="flex flex-wrap gap-1.5 text-[11.5px] font-[550] text-(--text-secondary) [&>span+span]:before:mr-1.5 [&>span+span]:before:opacity-60 [&>span+span]:before:content-['·']">
                      <span>{rule?.title ?? "Deleted rule"}</span>
                      <span>{thread?.name ?? "—"}</span>
                      {decision.supersedes ? <span>Upgrade of an existing download</span> : null}
                    </div>
                    <ReleaseLine release={decision.release} />
                    <p className="text-foreground text-[12.5px] leading-normal">
                      {explain(decision, now)}
                    </p>
                    <div className="flex gap-1.5">
                      <Button
                        disabled={busy || !rule?.enabled || !source?.enabled}
                        onClick={() => approve(decision)}
                        size="sm"
                      >
                        {decision.status === "error" ? (
                          <RefreshCwIcon data-icon="inline-start" />
                        ) : (
                          <CheckIcon data-icon="inline-start" />
                        )}
                        {decision.status === "waiting"
                          ? "Download now"
                          : decision.status === "error"
                            ? "Retry now"
                            : "Download"}
                      </Button>
                      <Button
                        disabled={busy}
                        onClick={() => ignore(decision)}
                        size="sm"
                        variant="ghost"
                      >
                        Skip this release
                      </Button>
                    </div>
                  </article>
                );
              })}
            </section>
          );
        })
      )}
    </div>
  );
}
