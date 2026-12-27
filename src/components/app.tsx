import { useQuery } from "@teyik0/furin/client";
import { cn } from "cn";
import { useAtomValue } from "jotai";
import { AlertCircleIcon, InfoIcon, PlusIcon, ZapIcon } from "lucide-react";
import { useId } from "react";

import type {
  LibraryState,
  LibraryTorrentDetail,
} from "../api/modules/torrents/helpers/projection";
import { useTorrentLibrary } from "../hooks/use-torrent-library";
import { torrentCount } from "../lib/bulk-report";
import { api } from "../lib/client";
import { dashboardAtom, detailPositionAtom, sessionAtom } from "../state/workspace";
import { ActionTooltip } from "./action-tooltip";
import type { AutomationSection } from "./automation/automation-center";
import { Detail } from "./detail/detail";
import { speed } from "./format";
import { Icon } from "./icon";
import { SidebarToggle } from "./sidebar-toggle";
import {
  TorrentLibraryList,
  TorrentLibraryToolbar,
  TorrentLibraryTree,
} from "./torrent-library-views";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Skeleton } from "./ui/skeleton";

const LISTED_FAILURES = 100;

export function App({
  dashboard,
  activeDestination,
  detail,
  requested,
}: {
  dashboard: LibraryState;
  activeDestination: string | null;
  /** Detail read by the page loader for its selection. */
  detail: LibraryTorrentDetail | null;
  /** Torrent requested by the `torrent` search param. */
  requested: string | undefined;
}) {
  const data = useAtomValue(dashboardAtom) ?? { ...dashboard, detailHost: null, host: null };
  const capabilities = useAtomValue(sessionAtom)?.capabilities;
  const position = useAtomValue(detailPositionAtom);
  const model = useTorrentLibrary({ activeDestination, dashboard: data, requested });
  const { setModal, pending, report, setReport, selectedId, destination, add, act } = model;
  const folder = data.host?.destinations.find((item) => item.id === destination?.id)?.downloadPath;
  // The live stream follows the same selection; the loader detail covers the time until it does.
  const selectedDetail = [data.detail, detail].find((item) => item && item.id === selectedId);
  const summary = data.torrents.find((torrent) => torrent.id === selectedId);
  return (
    <div className="@container/main flex h-svh min-h-0 min-w-0 flex-none flex-col overflow-hidden md:h-[calc(100svh-16px)]">
      <header className="flex shrink-0 items-center gap-3 px-5 pt-4 pb-3.5 max-md:px-3">
        <SidebarToggle className="md:hidden" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h1 className="truncate text-[21px]/[1.15] font-bold tracking-[-0.03em]">
            {destination?.name ?? "All torrents"}
          </h1>
          <p
            className="text-muted-foreground truncate text-[12px] data-[path=true]:font-mono data-[path=true]:text-[11.5px]"
            data-path={folder !== undefined}
            title={folder ?? data.server.name}
          >
            {folder ?? (destination ? `On ${data.server.name}` : "Every destination")}
          </p>
        </div>
        <ThroughputPulse history={data.history} session={data.session} />
        <div className="flex shrink-0 items-center gap-2">
          {capabilities?.administer ? (
            <AutomationsButton
              open={(section) =>
                setModal({
                  destinationId: activeDestination ?? "default",
                  section,
                  type: "automation",
                })
              }
            />
          ) : null}
          {capabilities?.manage ? (
            <Button
              className="bg-foreground text-background hover:bg-foreground/90 h-[34px] rounded-[10px] px-3! font-semibold max-md:px-2.5!"
              onClick={add}
            >
              <PlusIcon data-icon="inline-start" />
              Add torrent
            </Button>
          ) : null}
        </div>
      </header>
      {report !== null && (
        <Alert
          className={cn(
            "mx-5 mb-3 w-auto shrink-0 max-md:mx-3",
            report.tone === "error" &&
              "text-destructive border-(--danger-border) bg-(--danger-soft)",
          )}
          role={report.tone === "error" ? "alert" : "status"}
        >
          {report.tone === "error" ? <AlertCircleIcon /> : <InfoIcon />}
          <AlertDescription className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              {report.message}
              {report.failures.length > 0 ? (
                <ul className="m-0 mt-1.5 max-h-28 list-none overflow-y-auto p-0 text-[12px]">
                  {report.failures.slice(0, LISTED_FAILURES).map((failure) => (
                    <li className="wrap-anywhere" key={failure.id}>
                      <strong>{failure.name}</strong> — {failure.detail}
                    </li>
                  ))}
                  {report.failures.length > LISTED_FAILURES ? (
                    <li>and {torrentCount(report.failures.length - LISTED_FAILURES)} more</li>
                  ) : null}
                </ul>
              ) : null}
            </div>
            <ActionTooltip>
              <Button
                aria-label="Dismiss message"
                onClick={() => setReport(null)}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <Icon name="x" />
              </Button>
            </ActionTooltip>
          </AlertDescription>
        </Alert>
      )}
      <TorrentLibraryToolbar model={model} />
      <div
        className={cn(
          "grid min-h-0 min-w-0 flex-1 grid-cols-[minmax(0,1fr)] overflow-hidden border-t border-(--line)",
          selectedId !== null &&
            (position === "bottom"
              ? "grid-rows-[minmax(170px,1fr)_minmax(250px,1.15fr)] *:not-first:border-t @min-[900px]/main:grid-rows-[minmax(0,1fr)_300px]"
              : "grid-cols-[minmax(0,1fr)_clamp(340px,36%,440px)] *:not-first:border-l @max-[760px]/main:grid-cols-[minmax(0,1fr)] @max-[760px]/main:grid-rows-[minmax(170px,1fr)_minmax(250px,1.15fr)] @max-[760px]/main:*:not-first:border-t @max-[760px]/main:*:not-first:border-l-0"),
        )}
      >
        <section
          aria-label="Torrent list"
          className="@container/library flex min-h-0 min-w-0 flex-col overflow-hidden"
        >
          {model.view === "tree" ? (
            <TorrentLibraryTree model={model} />
          ) : (
            <TorrentLibraryList model={model} />
          )}
        </section>
        {selectedId === null ? null : selectedDetail && summary ? (
          <Detail
            act={act}
            busy={pending.has(selectedId)}
            data={data}
            open={setModal}
            torrent={{ ...selectedDetail, ...summary }}
          />
        ) : (
          <DetailLoading />
        )}
      </div>
    </div>
  );
}

/** Live session throughput with a sparkline of the server's recent speed history. */
function ThroughputPulse({
  history,
  session,
}: {
  history: LibraryState["history"];
  session: LibraryState["session"];
}) {
  const gradient = useId();
  const samples = history.slice(-48);
  const peak = Math.max(1, ...samples.map((sample) => Math.max(sample.download, sample.upload)));
  const line = (key: "download" | "upload") =>
    samples
      .map(
        (sample, index) =>
          `${((index / Math.max(1, samples.length - 1)) * 120).toFixed(1)},${(26 - (sample[key] / peak) * 22).toFixed(1)}`,
      )
      .join(" ");
  const [downValue, downUnit] = speed(session.downloadSpeed).split(" ");
  const [upValue, upUnit] = speed(session.uploadSpeed).split(" ");
  return (
    <div className="[&_em]:text-muted-foreground flex h-[34px] shrink-0 items-center gap-3 rounded-[10px] border border-(--line) bg-(--panel) pr-3 pl-2.5 @max-[640px]/main:hidden [&_b]:font-mono [&_b]:text-[13px] [&_b]:font-medium [&_b]:tabular-nums [&_em]:ml-0.5 [&_em]:text-[11px] [&_em]:not-italic [&_small]:flex [&_small]:items-center [&_small]:gap-1 [&_small]:text-[10px] [&_small]:font-semibold [&_small]:tracking-[0.06em] [&_small]:text-(--direction) [&_small]:uppercase">
      <span className="flex flex-col gap-0.5 leading-none" data-direction="down">
        <small>
          <Icon name="download" size={10} />
          Down
        </small>
        <b>
          {downValue}
          <em>{downUnit}</em>
        </b>
      </span>
      {samples.length > 1 ? (
        <svg
          aria-hidden="true"
          className="h-6 w-[120px] @max-[900px]/main:hidden"
          preserveAspectRatio="none"
          viewBox="0 0 120 28"
        >
          <defs>
            <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="var(--inbound)" stopOpacity="0.35" />
              <stop offset="1" stopColor="var(--inbound)" stopOpacity="0" />
            </linearGradient>
          </defs>
          <polygon fill={`url(#${gradient})`} points={`0,28 ${line("download")} 120,28`} />
          <polyline
            fill="none"
            points={line("download")}
            stroke="var(--inbound)"
            strokeLinejoin="round"
            strokeWidth="1.6"
            vectorEffect="non-scaling-stroke"
          />
          <polyline
            fill="none"
            opacity="0.85"
            points={line("upload")}
            stroke="var(--outbound)"
            strokeLinejoin="round"
            strokeWidth="1.2"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      ) : null}
      <span className="flex flex-col gap-0.5 leading-none" data-direction="up">
        <small>
          <Icon name="upload" size={10} />
          Up
        </small>
        <b>
          {upValue}
          <em>{upUnit}</em>
        </b>
      </span>
    </div>
  );
}

/** Opens the automation Inbox directly when releases are waiting for a decision. */
function AutomationsButton({ open }: { open: (section: AutomationSection) => void }) {
  const { data } = useQuery(api.automation.get.live());
  const waiting =
    data && "decisions" in data
      ? data.decisions.filter(
          (decision) => decision.status === "review" || decision.status === "error",
        ).length
      : 0;
  return (
    <ActionTooltip>
      <Button
        aria-describedby={waiting ? "automation-attention" : undefined}
        aria-label="Automations"
        className="relative size-[34px] rounded-[10px] border-(--line) bg-(--panel) dark:bg-(--panel)"
        onClick={() => open(waiting ? "inbox" : "rules")}
        size="icon"
        variant="outline"
      >
        <ZapIcon />
        {waiting ? (
          <span
            aria-hidden="true"
            className="absolute -top-1 -right-1 grid h-4 min-w-4 place-items-center rounded-full border-2 border-(--background) bg-(--outbound) px-1 text-[10px] font-bold text-(--background) tabular-nums"
          >
            {waiting}
          </span>
        ) : null}
        {waiting ? (
          <span className="sr-only" id="automation-attention">
            {waiting} release{waiting === 1 ? "" : "s"} need your decision
          </span>
        ) : null}
      </Button>
    </ActionTooltip>
  );
}

function DetailLoading() {
  return (
    <section
      aria-busy="true"
      aria-label="Loading details"
      className="flex min-h-0 min-w-0 flex-col gap-5 overflow-auto bg-(--panel) p-6"
    >
      <Skeleton className="h-5 w-64" />
      <Skeleton className="h-32 w-full" />
    </section>
  );
}
