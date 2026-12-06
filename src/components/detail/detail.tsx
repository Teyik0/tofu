import { useAtomValue } from "jotai";
import { memo } from "react";

import type { DetailActionsProps } from "../../hooks/use-detail-actions";
import { useDetailActions } from "../../hooks/use-detail-actions";
import { sessionAtom } from "../../state/workspace";
import { ActionTooltip } from "../action-tooltip";
import { bytes, duration, ratio, RELEASE_MARKER, speed, torrentStatusLabel } from "../format";
import { Icon } from "../icon";
import { glyphs } from "../status-glyph";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { DetailCommand } from "./detail-command";
import { DetailOrganization } from "./detail-organization";
import { DetailFiles, DetailInformation, DetailPeers, DetailTrackers } from "./detail-panels";
import { DetailTransferControls } from "./detail-transfer-controls";
import { PieceMosaic, SwarmMap } from "./detail-visuals";

const GLASS = "rounded-full border border-(--line) bg-(--panel)/75 backdrop-blur-md";
const TILE =
  "relative min-w-0 overflow-hidden rounded-xl border border-(--line) bg-(--background) px-3 py-[11px] [&_dt]:flex [&_dt]:items-center [&_dt]:gap-[5px] [&_dt]:text-[10.5px] [&_dt]:font-semibold [&_dt]:tracking-[0.06em] [&_dt]:uppercase [&_dd]:mt-1 [&_dd]:truncate [&_dd]:font-mono [&_dd]:text-[17px] [&_dd]:font-medium [&_dd]:tracking-[-0.02em] [&_dd]:tabular-nums [&_em]:text-muted-foreground [&_em]:ml-0.5 [&_em]:text-[11px] [&_em]:not-italic @min-[880px]/detail:[&_dd]:text-[15px]";

/**
 * The selected torrent: a hero over its piece map, its swarm statistics and the tabbed panels.
 * A wide panel (docked under the list) lays the three parts out as columns.
 */
export const Detail = memo(function DetailView({
  torrent,
  data,
  busy,
  act,
  open,
}: DetailActionsProps) {
  const model = useDetailActions({ torrent });
  const { verify, repair, reveal, pause, resume, fileError } = model;
  const destination = data.destinations.find((item) => item.id === torrent.destinationId);
  const stopped = torrent.status === "paused" || torrent.status === "error";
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
  const [whole = "", fraction] =
    torrent.progress === null ? ["—"] : (torrent.progress * 100).toFixed(1).split(".");
  const [downloadValue, downloadUnit] = speed(torrent.downloadSpeed).split(" ");
  const [uploadValue, uploadUnit] = speed(torrent.uploadSpeed).split(" ");
  const [eta, etaLabel] = stopped
    ? [torrentStatusLabel(torrent), "Status"]
    : torrent.status === "seeding"
      ? [ratio(torrent.ratio), "Ratio"]
      : torrent.progress === 1
        ? ["Complete", "Status"]
        : [torrent.eta === null ? "Calculating…" : duration(torrent.eta), "Time left"];
  return (
    <section
      aria-label="Torrent details"
      className="@container/detail flex min-h-0 min-w-0 flex-col overflow-auto bg-(--panel)"
      data-status={torrent.status}
    >
      <div className="flex flex-col @min-[880px]/detail:grid @min-[880px]/detail:h-full @min-[880px]/detail:min-h-0 @min-[880px]/detail:grid-cols-[minmax(280px,340px)_minmax(260px,330px)_minmax(0,1fr)]">
        <div className="flex shrink-0 flex-col @min-[880px]/detail:min-h-0 @min-[880px]/detail:overflow-auto @min-[880px]/detail:border-r @min-[880px]/detail:border-(--line)">
          <div className="relative shrink-0 overflow-hidden px-5 pt-[18px] pb-4 @min-[880px]/detail:px-[18px] @min-[880px]/detail:pt-3.5">
            <PieceMosaic torrent={torrent} />
            <div className="relative">
              <div className="mb-[26px] flex items-center justify-end gap-1 @min-[880px]/detail:mb-4 @min-[880px]/detail:justify-start">
                {manage ? (
                  <>
                    <Button
                      className={GLASS}
                      disabled={busy}
                      onClick={() =>
                        void act(torrent.id, () =>
                          torrent.storageIssue
                            ? repair.mutateAsync()
                            : stopped
                              ? resume.mutateAsync()
                              : pause.mutateAsync(),
                        )
                      }
                      size="sm"
                      variant="outline"
                    >
                      <Icon name={stopped ? "play" : "pause"} />
                      {torrent.storageIssue ? "Repair download" : stopped ? "Resume" : "Pause"}
                    </Button>
                    <ActionTooltip>
                      <Button
                        aria-label="Verify files"
                        className={GLASS}
                        disabled={busy || !torrent.pieces}
                        onClick={() => void act(torrent.id, () => verify.mutateAsync())}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <Icon name="shield" />
                      </Button>
                    </ActionTooltip>
                  </>
                ) : null}
                {host ? (
                  <ActionTooltip>
                    <Button
                      aria-label="Copy magnet link"
                      className={GLASS}
                      onClick={() => void navigator.clipboard.writeText(host.magnet)}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <Icon name="copy" />
                    </Button>
                  </ActionTooltip>
                ) : null}
                {manage ? (
                  <ActionTooltip>
                    <Button
                      aria-label="Remove torrent"
                      className={`${GLASS} text-destructive hover:text-destructive aria-expanded:text-destructive`}
                      onClick={() => open({ torrent, type: "remove" })}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <Icon name="trash" />
                    </Button>
                  </ActionTooltip>
                ) : null}
              </div>
              <div className="flex items-end justify-between gap-3 [text-shadow:0_2px_24px_var(--panel),0_0_2px_var(--panel)]">
                <p className="text-[76px] leading-[0.82] font-extrabold tracking-[-0.065em] tabular-nums @min-[880px]/detail:text-[64px]">
                  <span className="sr-only">
                    {torrent.progress === null
                      ? "Waiting for metadata"
                      : `${whole}.${fraction} % complete`}
                  </span>
                  <span aria-hidden="true">
                    {whole}
                    {fraction === undefined ? null : (
                      <span className="text-muted-foreground ml-0.5 text-[22px] font-semibold tracking-normal normal-nums @min-[880px]/detail:text-[19px]">
                        .{fraction}%
                      </span>
                    )}
                  </span>
                </p>
                <p className="min-w-0 pb-1 text-right">
                  <small className="text-muted-foreground block text-[10.5px] font-semibold tracking-[0.07em] uppercase">
                    {etaLabel}
                  </small>
                  <b className="block truncate text-[20px] font-bold tracking-[-0.03em]">{eta}</b>
                </p>
              </div>
            </div>
          </div>
          <div className="shrink-0 px-5 pb-4 @min-[880px]/detail:px-[18px]">
            <p className="mb-2.5 inline-flex h-[22px] max-w-full items-center gap-1.5 rounded-full bg-(--status-soft) pr-[9px] pl-[7px] text-[11.5px] font-semibold text-(--status) @min-[880px]/detail:mb-1.5">
              <Icon name={glyphs[torrent.status]} size={12} />
              <span className="truncate">{torrentStatusLabel(torrent)}</span>
            </p>
            <h2 className="text-[16px]/[1.3] font-bold tracking-[-0.02em] wrap-anywhere @min-[880px]/detail:line-clamp-2 @min-[880px]/detail:text-[14px]">
              {torrent.name.slice(0, split)}
              <span className="text-muted-foreground font-normal">{torrent.name.slice(split)}</span>
            </h2>
            <p className="text-muted-foreground mt-1 flex flex-wrap items-center gap-x-2 text-[12px]">
              <span className="font-mono tabular-nums">{bytes(torrent.length)}</span>
              <i aria-hidden="true" className="size-[3px] rounded-full bg-current opacity-50" />
              <span>
                {torrent.files.length} file{torrent.files.length === 1 ? "" : "s"}
              </span>
              <i aria-hidden="true" className="size-[3px] rounded-full bg-current opacity-50" />
              <span>{destination?.name ?? "Downloads"}</span>
            </p>
            {capabilities && !manage && stopped ? (
              <p className="text-muted-foreground mt-3 text-[12px]">
                This download is paused on {data.server.name}. Ask someone with Management access to
                resume it.
              </p>
            ) : null}
            {torrent.sharedData ? (
              <p className="text-muted-foreground mt-3 text-[12px]">
                Shared data is protected against writes. Repairing this torrent first creates a
                private copy and requires additional disk space.
              </p>
            ) : null}
            {torrent.error !== null && (
              <Alert
                className="mt-3 border-transparent bg-(--danger-soft) text-[12px]"
                variant="destructive"
              >
                <AlertDescription>
                  <Icon name="alert" />
                  {torrent.error}
                  {torrent.storageIssue !== null && manage && (
                    <>
                      {host?.storageIssue ? (
                        <>
                          <ul className="list-inside list-disc">
                            {host.storageIssue.paths.slice(0, 10).map((path) => (
                              <li className="break-all" key={path}>
                                {path}
                              </li>
                            ))}
                          </ul>
                          {host.storageIssue.paths.length > 10 && (
                            <p>And {host.storageIssue.paths.length - 10} more files.</p>
                          )}
                        </>
                      ) : null}
                      <div className="flex flex-wrap gap-2">
                        <Button
                          disabled={busy || torrent.status === "checking"}
                          onClick={() => void act(torrent.id, () => repair.mutateAsync())}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          {torrent.storageIssue.kind === "missing-files" ||
                          torrent.storageIssue.kind === "modified-files"
                            ? "Repair download"
                            : "Retry storage"}
                        </Button>
                        {capabilities?.owner ? (
                          <Button
                            disabled={busy || torrent.status === "checking"}
                            onClick={() => open({ torrent, type: "locate" })}
                            size="sm"
                            type="button"
                            variant="outline"
                          >
                            Locate files
                          </Button>
                        ) : null}
                      </div>
                      {torrent.status === "paused" && (
                        <p>Repair checks the remaining data and keeps this torrent paused.</p>
                      )}
                    </>
                  )}
                </AlertDescription>
              </Alert>
            )}
            {fileError !== null && (
              <Alert className="mt-3" variant="destructive">
                <AlertDescription>{fileError}</AlertDescription>
              </Alert>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-col gap-3 px-5 pb-[18px] @min-[880px]/detail:min-h-0 @min-[880px]/detail:overflow-auto @min-[880px]/detail:border-r @min-[880px]/detail:border-(--line) @min-[880px]/detail:p-3.5">
          <dl className="m-0 grid grid-cols-2 gap-2">
            <div className={TILE} data-direction="down">
              <dt className="text-(--direction)">
                <Icon name="download" size={11} />
                Download
              </dt>
              <dd>
                {downloadValue}
                <em>{downloadUnit}</em>
              </dd>
            </div>
            <div className={TILE} data-direction="up">
              <dt className="text-(--direction)">
                <Icon name="upload" size={11} />
                Upload
              </dt>
              <dd>
                {uploadValue}
                <em>{uploadUnit}</em>
              </dd>
            </div>
            <div className={TILE}>
              <dt className="text-muted-foreground">
                <Icon name="peers" size={11} />
                Swarm
              </dt>
              <dd>
                {torrent.peers}
                <em>peer{torrent.peers === 1 ? "" : "s"}</em> {torrent.seeds}
                <em>seed{torrent.seeds === 1 ? "" : "s"}</em>
              </dd>
            </div>
            <div className={TILE}>
              <dt className="text-muted-foreground">Ratio</dt>
              <dd>
                {ratio(torrent.ratio)}
                <em>{bytes(torrent.uploaded)} sent</em>
              </dd>
            </div>
          </dl>
          <SwarmMap host={host} torrent={torrent} />
          {manage ? (
            <DetailCommand
              act={act}
              busy={busy}
              data={data}
              model={model}
              open={open}
              torrent={torrent}
            />
          ) : null}
        </div>
        <Tabs
          className="min-h-0 flex-none gap-0 @min-[880px]/detail:flex @min-[880px]/detail:flex-col @min-[880px]/detail:overflow-hidden @min-[880px]/detail:pt-3"
          defaultValue={tabs[0]}
        >
          <TabsList
            aria-label="Details"
            className="mx-5 w-auto shrink-0 [scrollbar-width:none] justify-start gap-0.5 overflow-x-auto rounded-xl border border-(--line) bg-(--soft) p-[3px] group-data-horizontal/tabs:h-auto @min-[880px]/detail:mx-3.5"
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
          <div className="min-h-0 flex-none px-5 pt-3 pb-5 @min-[880px]/detail:flex-1 @min-[880px]/detail:overflow-auto @min-[880px]/detail:px-3.5">
            <TabsContent value="Files">
              <DetailFiles act={act} busy={busy} host={host} model={model} torrent={torrent} />
              {host ? (
                <div className="text-muted-foreground mt-2 flex items-center gap-2 rounded-[10px] border border-dashed border-(--line-strong) py-1.5 pr-1.5 pl-2.5 text-[11px]">
                  <Icon name="folder" size={14} />
                  <code
                    className="min-w-0 flex-1 truncate font-(family-name:--mono)"
                    title={host.savePath}
                  >
                    {host.savePath}
                  </code>
                  {Boolean(capabilities?.hostNative) && (
                    <Button
                      className="text-(--text-secondary)"
                      disabled={busy}
                      onClick={() => void act(torrent.id, () => reveal.mutateAsync())}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      Open folder
                    </Button>
                  )}
                </div>
              ) : null}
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
