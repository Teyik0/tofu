import { useMutation } from "@teyik0/furin/client";
import { cn } from "cn";
import { useAtomValue } from "jotai";
import { useState } from "react";

import type { TorrentHostDetail } from "../../api/modules/torrents/helpers/projection";
import type { FilePriority } from "../../api/modules/torrents/helpers/types";
import type { DetailActionsProps, useDetailActions } from "../../hooks/use-detail-actions";
import { api } from "../../lib/client";
import { sessionAtom } from "../../state/workspace";
import { ActionTooltip } from "../action-tooltip";
import { bytes, date, duration, percent, ratio, speed, useDateZone } from "../format";
import { Icon } from "../icon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { Progress } from "../ui/progress";
import { TabsContent } from "../ui/tabs";

const playable =
  /\.(?:3gp|aac|ac3|ape|asf|avi|divx|dts|flac|flv|m2ts|m4a|m4v|mka|mkv|mov|mp3|mp4|mpeg|mpg|mts|ogg|ogm|ogv|opus|rm|rmvb|ts|vob|wav|webm|wma|wmv)$/iu;

// Long torrents start folded so the panel stays a summary.
const FOLDED_FILES = 50;
const PRIORITIES = [
  { label: "High", value: "high" },
  { label: "Normal", value: "normal" },
  { label: "Skip", value: "skip" },
];
const ROW =
  "group/row -mx-1.5 flex items-center gap-2.5 rounded-[10px] px-1.5 py-[7px] hover:bg-(--surface-hover)";
const META = "text-muted-foreground font-mono text-[11px]/[16px] tabular-nums";

/** The torrent's files as a numbered track list with priority, playback and saving. */
export function DetailFiles({
  model: { setPriority, savingFile, downloadFile },
  torrent,
  busy,
  act,
  open,
  host,
}: Pick<DetailActionsProps, "torrent" | "busy" | "act" | "open"> & {
  host: TorrentHostDetail | null;
  model: ReturnType<typeof useDetailActions>;
}) {
  const capabilities = useAtomValue(sessionAtom)?.capabilities;
  const [unfolded, setUnfolded] = useState(false);
  const files = unfolded ? torrent.files : torrent.files.slice(0, FOLDED_FILES);
  return (
    <section aria-label="Files">
      {torrent.files.length === 0 ? (
        <p className="text-muted-foreground py-4 text-center text-[12px]">
          Waiting for torrent metadata.
        </p>
      ) : (
        <ol className="m-0 list-none p-0">
          {files.map((file) => {
            const play =
              (file.progress === 1 || torrent.status !== "paused") && playable.test(file.name);
            const path = host?.files[file.index]?.path;
            const folder = path?.split("/").slice(1, -1).join("/");
            const manage = capabilities?.manage === true;
            return (
              <li className={ROW} key={file.index}>
                {play ? (
                  <ActionTooltip>
                    <button
                      aria-label={`Play ${file.name}`}
                      className="grid size-7 shrink-0 place-items-center rounded-lg border border-(--line) bg-(--background) text-(--inbound) transition-colors duration-150 group-hover/row:border-transparent group-hover/row:bg-(--primary) group-hover/row:text-(--primary-foreground) focus-visible:border-transparent focus-visible:bg-(--primary) focus-visible:text-(--primary-foreground)"
                      onClick={() =>
                        // The player needs a full page load for its cross-origin isolation.
                        window.location.assign(`/player/${torrent.id}?file=${file.index}`)
                      }
                      type="button"
                    >
                      <Icon name="play" size={12} />
                    </button>
                  </ActionTooltip>
                ) : (
                  <span
                    aria-hidden="true"
                    className="text-muted-foreground grid size-7 shrink-0 place-items-center rounded-lg border border-(--line) bg-(--background)"
                  >
                    <Icon name="file" size={14} />
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span
                    className={cn(
                      "block truncate text-[12.5px]/[18px] font-medium",
                      file.priority === "skip" && "text-muted-foreground line-through",
                    )}
                    title={path ?? file.name}
                  >
                    {file.name}
                  </span>
                  <span className={cn(META, "flex items-center gap-2 whitespace-nowrap")}>
                    {folder ? <span className="min-w-0 truncate">{folder}</span> : null}
                    {bytes(file.length)}
                    {file.progress === 1 ? null : (
                      <>
                        <Progress
                          aria-label={`Progress for ${file.name}`}
                          className="max-w-20 flex-1 **:data-[slot=progress-indicator]:bg-(--status) **:data-[slot=progress-track]:h-[3px] **:data-[slot=progress-track]:bg-(--progress-track)"
                          value={file.progress === null ? null : file.progress * 100}
                        />
                        {percent(file.progress)}
                      </>
                    )}
                    {file.priority === "normal" ? null : (
                      <Badge
                        className="h-4 px-1.5 font-sans text-[10.5px]"
                        variant={file.priority === "high" ? "secondary" : "outline"}
                      >
                        {file.priority === "high" ? "High" : "Skipped"}
                      </Badge>
                    )}
                  </span>
                </span>
                {manage || file.progress === 1 ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      aria-label={`More actions for ${file.name}`}
                      render={
                        <Button
                          className="text-muted-foreground hover:text-foreground"
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        />
                      }
                    >
                      <Icon name="more" size={15} />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      <DropdownMenuGroup>
                        <DropdownMenuItem
                          disabled={busy || file.progress !== 1 || savingFile !== null}
                          onClick={() => void downloadFile(file.index, file.name)}
                        >
                          <Icon name="download" />
                          Save file
                        </DropdownMenuItem>
                        {capabilities?.owner && path ? (
                          <DropdownMenuItem
                            disabled={busy}
                            onClick={() => open({ path, torrent, type: "rename" })}
                          >
                            <Icon name="edit" />
                            Rename…
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuGroup>
                      {manage ? (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuRadioGroup
                            onValueChange={(value: FilePriority) =>
                              void act(torrent.id, () => setPriority.mutateAsync(file.index, value))
                            }
                            value={file.priority}
                          >
                            <DropdownMenuLabel>Priority</DropdownMenuLabel>
                            {PRIORITIES.map((item) => (
                              <DropdownMenuRadioItem
                                closeOnClick
                                disabled={busy}
                                key={item.value}
                                value={item.value}
                              >
                                {item.label}
                              </DropdownMenuRadioItem>
                            ))}
                          </DropdownMenuRadioGroup>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
      {torrent.files.length > FOLDED_FILES ? (
        <Button
          className="mt-1 px-0"
          onClick={() => setUnfolded(!unfolded)}
          size="sm"
          type="button"
          variant="link"
        >
          {unfolded ? "Show fewer files" : `Show all ${torrent.files.length} files`}
        </Button>
      ) : null}
    </section>
  );
}

export function DetailTrackers({
  model: { announce, setTrackers, trackerLabels },
  torrent,
  busy,
  act,
  open,
  host,
}: Pick<DetailActionsProps, "torrent" | "busy" | "act" | "open"> & {
  host: TorrentHostDetail;
  model: ReturnType<typeof useDetailActions>;
}) {
  return (
    <TabsContent value="Trackers">
      <div className="mb-1 flex items-center justify-end gap-1.5">
        <Button
          disabled={busy || torrent.status === "paused" || !host.trackers.length}
          onClick={() => void act(torrent.id, () => announce.mutateAsync())}
          size="sm"
          type="button"
          variant="outline"
        >
          <Icon name="refresh" size={15} />
          Reannounce
        </Button>
        <Button
          onClick={() => open({ torrent, type: "trackers" })}
          size="sm"
          type="button"
          variant="outline"
        >
          <Icon name="edit" size={15} />
          Manage trackers
        </Button>
      </div>
      {host.trackers.length ? (
        <ul className="m-0 list-none p-0">
          {host.trackers.map((row) => (
            <li className={ROW} key={row.url}>
              <span className="min-w-0 flex-1">
                <span className="block font-mono text-[11.5px] wrap-anywhere">{row.url}</span>
                <span className="text-muted-foreground block text-[11px] wrap-anywhere">
                  {[
                    row.seeds === null ? null : `${row.seeds} seed${row.seeds === 1 ? "" : "s"}`,
                    row.leeches === null
                      ? null
                      : `${row.leeches} peer${row.leeches === 1 ? "" : "s"}`,
                    row.lastAnnounce
                      ? `announced ${duration((Date.now() - row.lastAnnounce) / 1000)} ago`
                      : null,
                    row.interval === null ? null : `every ${duration(row.interval)}`,
                    row.message,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "Not announced yet"}
                </span>
              </span>
              <Badge
                className={cn(
                  "text-[11px]/[16px]",
                  row.status === "working" && "bg-(--inbound-soft) text-(--inbound)",
                )}
                variant={row.status === "error" ? "destructive" : "secondary"}
              >
                {trackerLabels[row.status]}
              </Badge>
              <ActionTooltip>
                <Button
                  aria-label={`Remove ${row.url}`}
                  className="text-muted-foreground hover:text-destructive"
                  disabled={busy}
                  onClick={() =>
                    void act(torrent.id, () =>
                      setTrackers.mutateAsync({
                        urls: host.trackers
                          .filter((tracker) => tracker.url !== row.url)
                          .map((tracker) => tracker.url),
                      }),
                    )
                  }
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <Icon name="trash" size={15} />
                </Button>
              </ActionTooltip>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground px-4 py-10 text-center text-[12.5px]">
          No trackers. Discovery can use DHT or direct peers.
        </p>
      )}
    </TabsContent>
  );
}

export function DetailPeers({
  torrent,
  open,
  host,
  act,
  busy,
}: Pick<DetailActionsProps, "torrent" | "open" | "act" | "busy"> & { host: TorrentHostDetail }) {
  const ban = useMutation(api.torrents({ id: torrent.id }).ban.post);
  return (
    <TabsContent value="Peers">
      <div className="mb-1 flex justify-end">
        <Button
          disabled={torrent.status === "paused"}
          onClick={() => open({ torrent, type: "peer" })}
          size="sm"
          type="button"
          variant="outline"
        >
          <Icon name="plus" size={15} />
          Add a peer
        </Button>
      </div>
      {host.peerList.length ? (
        <ul className="m-0 list-none p-0">
          {host.peerList.map((peer) => (
            <li className={ROW} key={peer.id}>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px]/[18px] font-medium">
                  {peer.client}
                  <span className="text-muted-foreground font-normal">
                    {peer.progress === null ? null : ` · has ${percent(peer.progress)}`}
                  </span>
                </span>
                <span className={cn(META, "block wrap-anywhere")}>
                  {peer.address} · {peer.transport}
                  {peer.flags ? (
                    <span title="I: interested; i: peer interested; C: upload choked; c: download choked">
                      {` · ${peer.flags}`}
                    </span>
                  ) : null}
                </span>
              </span>
              <span className="flex shrink-0 flex-col text-right font-mono text-[11.5px] tabular-nums">
                <span className="text-(--inbound)">↓ {speed(peer.downloadSpeed)}</span>
                <span className="text-(--outbound)">↑ {speed(peer.uploadSpeed)}</span>
              </span>
              <Button
                aria-label={`Ban ${peer.address}`}
                className="text-muted-foreground hover:text-destructive"
                disabled={busy || !peer.ip}
                onClick={() => {
                  if (peer.ip) {
                    const address = peer.ip.startsWith("::ffff:") ? peer.ip.slice(7) : peer.ip;
                    void act(torrent.id, () => ban.mutateAsync({ address }));
                  }
                }}
                size="sm"
                title="Block this IP address for all torrents on this server"
                type="button"
                variant="ghost"
              >
                Ban
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground px-4 py-10 text-center text-[12.5px]">
          {torrent.status === "paused"
            ? "Connections are closed while paused."
            : "No peers connected yet."}
        </p>
      )}
    </TabsContent>
  );
}

export function DetailInformation({
  torrent,
  host,
}: Pick<DetailActionsProps, "torrent"> & { host: TorrentHostDetail | null }) {
  const zone = useDateZone();
  const stats = [
    ["Torrent hash", torrent.id],
    host ? ["Folder", host.savePath] : null,
    host?.finalPath ? ["Folder once complete", host.finalPath] : null,
    host?.moveError ? ["Move postponed", host.moveError] : null,
    ["Downloaded", bytes(torrent.downloaded)],
    ["Uploaded", bytes(torrent.uploaded)],
    ["Ratio", ratio(torrent.ratio)],
    ["Swarm · seeds / peers", `${torrent.swarmSeeds ?? "—"} / ${torrent.swarmPeers ?? "—"}`],
    ["Active time", duration(torrent.activeSeconds)],
    ["Seeding time", duration(torrent.seedSeconds)],
    ["Added on", date(torrent.addedAt, zone)],
    ["Completed on", date(torrent.completedAt, zone)],
    ["Last transfer", date(torrent.lastTransferAt, zone)],
    ["Data received over the network", bytes(torrent.received)],
    ["Piece size", bytes(torrent.pieceLength)],
    ["Visibility", torrent.private ? "Private torrent" : "Public torrent"],
    ["Created with", torrent.createdBy || "—"],
    ["Comment", torrent.comment || "—"],
  ];
  return (
    <TabsContent value="Information">
      <dl className="[&_dt]:text-muted-foreground m-0 grid grid-cols-2 gap-x-8 gap-y-0 *:flex *:flex-col *:gap-1 *:border-b *:border-dashed *:border-(--line) *:py-2.5 @max-[560px]/detail:grid-cols-1 [&_dd]:text-left [&_dd]:leading-[1.55] [&_dt]:text-[11.5px] [&>div:nth-child(-n+2)]:col-span-full [&>div:nth-child(-n+2)>dd]:font-(family-name:--mono) [&>div:nth-child(-n+2)>dd]:text-[11.5px]">
        {stats.map((stat) =>
          stat ? (
            <div key={stat[0]}>
              <dt className="text-[12.5px] text-(--text-secondary)">{stat[0]}</dt>
              <dd className="text-foreground text-right text-[12.5px] font-[550] wrap-anywhere tabular-nums">
                {stat[1]}
              </dd>
            </div>
          ) : null,
        )}
      </dl>
    </TabsContent>
  );
}
