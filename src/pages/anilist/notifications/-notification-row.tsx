import { BellIcon, CheckCheckIcon, DownloadIcon, ExternalLinkIcon, ZapIcon } from "lucide-react";
import { useRef } from "react";

import type { AniListNotification } from "@/api/modules/anilist/helpers/notifications";
import type { AniListEntry, AniListMedia } from "@/api/modules/anilist/helpers/types";
import type { AutomationRule, AutomationState } from "@/api/modules/automation/model";
import type { LibraryTorrent, LiveState } from "@/api/modules/torrents/helpers/projection";
import { ActionTooltip } from "@/components/action-tooltip";
import { date, relative, statusLabels, useDateZone } from "@/components/format";
import { Button } from "@/components/ui/button";
import { holdsEveryFile } from "@/lib/library-sort";

import { NotificationAutomation } from "./-notification-automation";

const copyTextClass = "mt-1 text-[12px] text-muted-foreground wrap-anywhere";

const automationLabels: Record<AutomationRule["status"], string> = {
  active: "Automated",
  error: "Automation error",
  paused: "Paused",
  running: "Automated",
  "source-disabled": "Source disabled",
};

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: One row renders every notification kind and its actions.
export function NotificationRow({
  notification,
  now,
  openEpisode,
  torrents,
  entry,
  rule,
  automation,
  dashboard,
  expanded,
  toggleAutomation,
}: {
  notification: AniListNotification;
  now: number;
  openEpisode: (notification: AniListNotification) => void;
  torrents: LibraryTorrent[];
  entry: AniListMedia | AniListEntry | null;
  rule: AutomationRule | undefined;
  automation: AutomationState;
  dashboard: LiveState | null;
  expanded: boolean;
  toggleAutomation: () => void;
}) {
  const zone = useDateZone();
  const trigger = useRef<HTMLButtonElement>(null);
  const active = rule?.enabled === true;
  const automationLabel = rule ? automationLabels[rule.status] : null;
  const matches = notification.sources.flatMap((source) => {
    const torrent = torrents.find((item) => item.id === source.torrentId);
    return torrent ? [{ source, torrent }] : [];
  });
  const match =
    matches.find((item) => item.source.status === "playable" && !item.torrent.storageIssue) ??
    matches[0];
  const unavailable =
    match &&
    (match.source.status === "unavailable" ||
      match.torrent.storageIssue ||
      match.torrent.status === "error");
  const downloaded =
    match &&
    !unavailable &&
    match.torrent.status !== "checking" &&
    (match.source.progress === 1 || holdsEveryFile(match.torrent));
  let label = "Download episode";
  if (match) {
    label = statusLabels[match.torrent.status];
    if (downloaded) {
      label = "Downloaded";
    }
    if (unavailable) {
      label = "Files unavailable";
    }
  }
  return (
    <article
      className="border-border bg-card overflow-hidden rounded-[12px] border data-[automation-open=true]:border-[color-mix(in_srgb,var(--primary)_60%,var(--border))]"
      data-automation-open={expanded}
    >
      <div className="notification-row flex items-center gap-5 p-[18px] max-[581px]:grid max-[581px]:grid-cols-[44px_minmax(0,1fr)] max-[581px]:gap-3 max-[581px]:p-3.5">
        <div
          aria-hidden="true"
          className="bg-muted text-muted-foreground grid h-[76px] flex-[0_0_55px] place-items-center overflow-hidden rounded-[6px] max-[581px]:h-16 max-[581px]:w-11 [&_img]:size-full [&_img]:object-cover"
        >
          {notification.image ? (
            <img alt="" height={76} loading="lazy" src={notification.image} width={55} />
          ) : (
            <BellIcon />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-muted-foreground mb-1.5 flex flex-wrap items-center gap-3 text-[10px]">
            <span className="text-primary font-[650] tracking-[0.8px]">
              {notification.episode === null
                ? notification.type?.replaceAll("_", " ")
                : `EPISODE ${String(notification.episode).padStart(2, "0")}`}
            </span>
            <time
              dateTime={
                notification.createdAt
                  ? new Date(notification.createdAt * 1000).toISOString()
                  : undefined
              }
              title={date(
                notification.createdAt === null ? null : notification.createdAt * 1000,
                zone,
              )}
            >
              {relative(
                notification.createdAt === null ? null : notification.createdAt * 1000,
                now,
              )}
            </time>
          </div>
          <a
            className="hover:text-primary! text-[15px] font-semibold wrap-anywhere"
            href={notification.url}
            rel="noreferrer"
            target="_blank"
          >
            {notification.title}
          </a>
          <p className={copyTextClass}>{notification.text}</p>
          {notification.reason ? <p className={copyTextClass}>{notification.reason}</p> : null}
          {active && rule ? (
            <p className="text-primary mt-1 flex items-center gap-[5px] text-[11px] wrap-anywhere">
              <ZapIcon aria-hidden="true" className="size-3 shrink-0" />
              {dashboard?.host?.destinations.find(
                (destination) => destination.id === rule.destinationId,
              )?.name ?? "Downloads"}{" "}
              · {rule.resolutions.join(" → ") || "Any quality"} ·{" "}
              {rule.languages.join(" → ") || "Any language"}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2 max-[581px]:col-start-2 max-[581px]:min-w-0">
          {notification.anime && notification.episode !== null ? (
            <Button
              aria-label={`${match ? "View" : "Download"} episode ${notification.episode} of ${notification.title}`}
              onClick={() => openEpisode(notification)}
              variant={match ? "outline" : "secondary"}
            >
              {downloaded ? (
                <CheckCheckIcon data-icon="inline-start" />
              ) : (
                <DownloadIcon data-icon="inline-start" />
              )}
              {label}
            </Button>
          ) : (
            <Button
              aria-label={`View ${notification.title} on AniList`}
              render={<a href={notification.url} rel="noreferrer" target="_blank" />}
              size="icon"
              variant="ghost"
            >
              <ExternalLinkIcon />
            </Button>
          )}
          {entry && dashboard ? (
            <ActionTooltip>
              <Button
                aria-controls={`notification-automation-${notification.id}`}
                aria-expanded={expanded}
                aria-label={`${rule ? "Edit" : "Set up"} automation for ${entry.title}`}
                onClick={toggleAutomation}
                ref={trigger}
                size={automationLabel ? "sm" : "icon"}
                variant={active || expanded ? "secondary" : "outline"}
              >
                <ZapIcon data-icon={automationLabel ? "inline-start" : undefined} />
                {automationLabel}
              </Button>
            </ActionTooltip>
          ) : null}
        </div>
      </div>
      {expanded && entry && dashboard ? (
        <NotificationAutomation
          automation={automation}
          close={() => {
            toggleAutomation();
            trigger.current?.focus();
          }}
          dashboard={dashboard}
          entry={entry}
          id={`notification-automation-${notification.id}`}
          rule={rule}
        />
      ) : null}
    </article>
  );
}
