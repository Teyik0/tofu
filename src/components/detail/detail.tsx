import { useAtomValue } from "jotai";
import { Fragment, memo } from "react";

import type { DetailActionsProps } from "../../hooks/use-detail-actions";
import { useDetailActions } from "../../hooks/use-detail-actions";
import { sessionAtom } from "../../state/workspace";
import {
  bytes,
  duration,
  percent,
  ratio,
  RELEASE_MARKER,
  repairLabel,
  speed,
  torrentStatusLabel,
  waitingReason,
} from "../format";
import { Icon } from "../icon";
import { limitOrigin } from "../seeding-rule-fields";
import { TorrentMenuItems } from "../torrent-menu";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { DetailOrganization } from "./detail-organization";
import { DetailFiles, DetailInformation, DetailPeers, DetailTrackers } from "./detail-panels";
import { DetailTransferControls } from "./detail-transfer-controls";
import { PieceStrip } from "./detail-visuals";

const LISTED_PATHS = 10;
const NAME_PART = /[^.]+|\.[^.]*/gu;

export const Detail = memo(function DetailView({
  torrent,
  data,
  busy,
  act,
  open,
}: DetailActionsProps) {
  const model = useDetailActions({ torrent });
  const { repair, reveal, pause, resume, fileError } = model;
  const destination = data.destinations.find((item) => item.id === torrent.destinationId);
  const stopped = torrent.status === "paused" || torrent.status === "error";
  const complete = torrent.progress === 1;
  const seeding = torrent.status === "seeding";
  const capabilities = useAtomValue(sessionAtom)?.capabilities;
  const manage = capabilities?.manage === true;
  // Paths, peers and trackers arrive only for administrators, through the live stream.
  const host = data.detailHost?.id === torrent.id ? data.detailHost : null;
  const tabs = model.tabs.filter(
    (name) =>
      (host || (name !== "Trackers" && name !== "Peers")) && (manage || name !== "Settings"),
  );
  const marker = RELEASE_MARKER.exec(torrent.name);
  const split = marker && marker.index > 0 ? marker.index : torrent.name.length;
  const goal = host?.seedingGoal ?? null;
  const ratioLimit = goal?.ratio.value ?? -1;
  const remaining = torrent.files.reduce(
    (sum, file) => (file.priority === "skip" ? sum : sum + file.length - (file.downloaded ?? 0)),
    0,
  );
  const waiting = waitingReason(torrent);
  const outlook = seeding
    ? ratioLimit >= 0 && !torrent.forceStart
      ? `${goal?.action.value === "remove" ? "leaves the list" : "stops"} at ${ratio(ratioLimit)}${goal ? ` (${limitOrigin(goal.ratio)})` : ""}`
      : null
    : complete || torrent.downloaded === null
      ? null
      : stopped
        ? remaining > 0
          ? `${bytes(remaining)} remaining`
          : null
        : torrent.status === "downloading" && torrent.eta !== null
          ? `${duration(torrent.eta)} left`
          : null;
  const facts = complete
    ? [
        ["Upload", speed(torrent.uploadSpeed)],
        ["Sent", bytes(torrent.uploaded)],
        ["Peers", String(torrent.peers)],
        ["Seeding for", duration(torrent.seedSeconds)],
      ]
    : [
        ["Download", speed(torrent.downloadSpeed)],
        ["Upload", speed(torrent.uploadSpeed)],
        ["Peers", String(torrent.peers)],
        ["Ratio", ratio(torrent.ratio)],
      ];
  const unfinished = torrent.storageIssue?.kind === "unfinished-operation";
  return (
    <section
      aria-label="Torrent details"
      className="@container/detail flex min-h-0 min-w-0 flex-col overflow-auto bg-(--panel)"
      data-status={torrent.status}
    >
      <div className="flex flex-col @min-[880px]/detail:grid @min-[880px]/detail:h-full @min-[880px]/detail:min-h-0 @min-[880px]/detail:grid-cols-[minmax(320px,380px)_minmax(0,1fr)]">
        <div className="flex shrink-0 flex-col gap-3 px-5 pt-4 pb-3 @min-[880px]/detail:min-h-0 @min-[880px]/detail:overflow-auto @min-[880px]/detail:border-r @min-[880px]/detail:border-(--line)">
          <div>
            <h2 className="text-[15px]/[1.3] font-bold tracking-[-0.02em] wrap-anywhere">
              {torrent.name.slice(0, split)}
              <span className="text-muted-foreground font-normal">
                {[...torrent.name.slice(split).matchAll(NAME_PART)].map(({ 0: part, index }) => (
                  <Fragment key={index}>
                    <wbr />
                    {part}
                  </Fragment>
                ))}
              </span>
            </h2>
            <p className="text-muted-foreground mt-0.5 text-[12px]">
              {torrent.selected.length === torrent.length
                ? bytes(torrent.length)
                : `${bytes(torrent.selected.length)} of ${bytes(torrent.length)} selected`}{" "}
              · {torrent.files.length} file
              {torrent.files.length === 1 ? "" : "s"} · {destination?.name ?? "Downloads"}
            </p>
          </div>
          {torrent.verificationError === null ? null : (
            <Alert
              className="border-transparent bg-(--danger-soft) text-[12px]"
              variant="destructive"
            >
              <AlertTitle>Verification failed</AlertTitle>
              <AlertDescription>{torrent.verificationError}</AlertDescription>
            </Alert>
          )}
          {torrent.error === null ? null : (
            <Alert
              className="border-transparent bg-(--danger-soft) text-[12px]"
              variant="destructive"
            >
              <AlertTitle>{torrentStatusLabel(torrent)}</AlertTitle>
              <AlertDescription className="[&_p]:mb-0!">
                <p>
                  {unfinished && !manage
                    ? "An interrupted file operation is not finished for this torrent. The files to check are named on a device that manages Tofu."
                    : torrent.error}
                </p>
                {manage && host?.storageIssue ? (
                  <ul
                    aria-label={unfinished ? "Listed files" : undefined}
                    className="mt-1 font-mono text-[11px]"
                  >
                    {host.storageIssue.paths.slice(0, LISTED_PATHS).map((path) => (
                      <li className="break-all" key={path}>
                        {path}
                      </li>
                    ))}
                    {host.storageIssue.paths.length > LISTED_PATHS ? (
                      <li>And {host.storageIssue.paths.length - LISTED_PATHS} more files.</li>
                    ) : null}
                  </ul>
                ) : null}
                {manage && unfinished ? (
                  <p>
                    Until then this torrent stays stopped and Tofu keeps every copy. You can also
                    remove the torrent: its files stay on disk.
                  </p>
                ) : null}
                {manage && torrent.storageIssue && !unfinished && torrent.status === "paused" ? (
                  <p>Repair checks the remaining data and keeps this torrent paused.</p>
                ) : null}
              </AlertDescription>
            </Alert>
          )}
          {host?.moveError && torrent.status !== "moving" ? (
            <Alert className="text-[12px]">
              <AlertTitle>Move postponed</AlertTitle>
              <AlertDescription className="text-[12px] [&_p]:mb-0!">
                <p>{host.moveError}</p>
                <p>The download stays in its current folder. Tofu tries again automatically.</p>
              </AlertDescription>
            </Alert>
          ) : null}
          {torrent.status === "error" && !torrent.progress ? null : (
            <div className="flex flex-col gap-1.5">
              <div className="flex items-baseline justify-between gap-3">
                <b className="text-[20px]/none font-bold tracking-[-0.03em]">
                  {seeding ? `Ratio ${ratio(torrent.ratio)}` : percent(torrent.progress)}
                </b>
                <span className="text-muted-foreground min-w-0 truncate text-[12px]">
                  <span className="font-semibold text-(--status)">
                    {torrentStatusLabel(torrent)}
                  </span>
                  {outlook ? ` · ${outlook}` : null}
                </span>
              </div>
              <PieceStrip torrent={torrent} />
              {waiting ? <p className="text-muted-foreground text-[12px]">{waiting}</p> : null}
            </div>
          )}
          {stopped ? null : (
            <dl className="[&_dt]:text-muted-foreground m-0 flex justify-between gap-2 [&_dd]:mt-px [&_dd]:font-mono [&_dd]:text-[12.5px] [&_dd]:font-medium [&_dd]:tracking-[-0.02em] [&_dd]:whitespace-nowrap [&_dd]:tabular-nums [&_dt]:text-[11px]">
              {facts.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          )}
          {capabilities && !manage && stopped ? (
            <p className="text-muted-foreground text-[12px]">
              This download is paused on {data.server.name}. Ask someone with Management access to
              resume it.
            </p>
          ) : null}
          {torrent.sharedData ? (
            <p className="text-muted-foreground text-[12px]">
              Shared data is protected against writes. Repairing this torrent first creates a
              private copy and requires additional disk space.
            </p>
          ) : null}
          {fileError === null ? null : (
            <Alert variant="destructive">
              <AlertDescription>{fileError}</AlertDescription>
            </Alert>
          )}
          {manage ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                className={
                  stopped ? "bg-foreground text-background hover:bg-foreground/90" : undefined
                }
                disabled={busy || (torrent.storageIssue !== null && torrent.status === "checking")}
                onClick={() =>
                  void act(torrent.id, () =>
                    torrent.storageIssue
                      ? repair.mutateAsync()
                      : stopped
                        ? resume.mutateAsync()
                        : pause.mutateAsync(),
                  )
                }
                type="button"
                variant={stopped ? "default" : "outline"}
              >
                <Icon name={stopped ? "play" : "pause"} />
                {torrent.storageIssue
                  ? repairLabel(torrent.storageIssue)
                  : stopped
                    ? "Resume"
                    : "Pause"}
              </Button>
              {torrent.storageIssue && !unfinished && capabilities.owner ? (
                <Button
                  disabled={busy || torrent.status === "checking"}
                  onClick={() => open({ torrent, type: "locate" })}
                  type="button"
                  variant="outline"
                >
                  Locate files
                </Button>
              ) : null}
              {capabilities.hostNative && !torrent.storageIssue ? (
                <Button
                  disabled={busy}
                  onClick={() => void act(torrent.id, () => reveal.mutateAsync())}
                  type="button"
                  variant="outline"
                >
                  Open folder
                </Button>
              ) : null}
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label="More actions"
                  render={
                    <Button className="ml-auto" size="icon" type="button" variant="outline" />
                  }
                >
                  <Icon name="more" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <TorrentMenuItems
                    act={act}
                    busy={busy}
                    destinations={data.destinations}
                    open={open}
                    torrent={torrent}
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : null}
        </div>
        <Tabs
          className="min-h-0 flex-none gap-0 @min-[880px]/detail:flex @min-[880px]/detail:flex-col @min-[880px]/detail:overflow-auto"
          defaultValue={tabs[0]}
        >
          <div className="sticky top-0 z-1 shrink-0 bg-(--panel) px-5 py-1 @min-[880px]/detail:px-3.5 @min-[880px]/detail:pt-3">
            <TabsList
              aria-label="Details"
              className="w-full [scrollbar-width:none] justify-start gap-0.5 overflow-x-auto rounded-xl border border-(--line) bg-(--soft) p-[3px] group-data-horizontal/tabs:h-auto"
            >
              {tabs.map((name) => (
                <TabsTrigger
                  className="hover:text-foreground data-active:text-foreground dark:data-active:text-foreground h-7 min-w-fit flex-1 rounded-[8px] px-2 text-[12px] font-medium text-(--text-secondary) data-active:bg-(--panel) data-active:shadow-[0_1px_2px_#0000001f,inset_0_0_0_1px_var(--line)] @max-[400px]/detail:px-1.5 dark:data-active:border-transparent dark:data-active:bg-(--panel)"
                  key={name}
                  value={name}
                >
                  {name.replace("Information", "Info")}
                  {name === "Files" || name === "Peers" || (name === "Trackers" && host) ? (
                    <b className="text-muted-foreground font-mono text-[10px] font-medium tabular-nums @max-[400px]/detail:hidden">
                      {name === "Files"
                        ? torrent.files.length
                        : name === "Peers"
                          ? torrent.peers
                          : host?.trackers.length}
                    </b>
                  ) : null}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <div className="px-5 pt-2 pb-5 @min-[880px]/detail:px-3.5">
            <TabsContent value="Files">
              <DetailFiles
                act={act}
                busy={busy}
                host={host}
                model={model}
                open={open}
                torrent={torrent}
              />
            </TabsContent>
            {host ? (
              <>
                <DetailTrackers
                  act={act}
                  busy={busy}
                  host={host}
                  model={model}
                  open={open}
                  torrent={torrent}
                />
                <DetailPeers act={act} busy={busy} host={host} open={open} torrent={torrent} />
              </>
            ) : null}
            <DetailInformation host={host} torrent={torrent} />
            {manage ? (
              <TabsContent className="flex flex-col gap-6" value="Settings">
                <DetailOrganization
                  act={act}
                  busy={busy}
                  data={data}
                  key={`${torrent.id}:${torrent.categoryId}:${torrent.autoManaged}:${torrent.tags.join(",")}`}
                  torrent={torrent}
                />
                <DetailTransferControls
                  act={act}
                  busy={busy}
                  goal={goal}
                  key={`${torrent.id}:${JSON.stringify(torrent.seeding)}`}
                  torrent={torrent}
                />
              </TabsContent>
            ) : null}
          </div>
        </Tabs>
      </div>
    </section>
  );
});
