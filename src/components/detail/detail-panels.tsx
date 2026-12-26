// biome-ignore-all lint/suspicious/noArrayIndexKey: table cells have fixed positions and no component state.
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
import { bytes, date, duration, percent, speed, useDateZone } from "../format";
import { Icon } from "../icon";
import { TorrentRenames } from "../torrent-renames";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Progress } from "../ui/progress";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { TabsContent } from "../ui/tabs";

const playable =
  /\.(?:3gp|aac|ac3|ape|asf|avi|divx|dts|flac|flv|m2ts|m4a|m4v|mka|mkv|mov|mp3|mp4|mpeg|mpg|mts|ogg|ogm|ogv|opus|rm|rmvb|ts|vob|wav|webm|wma|wmv)$/iu;

// Long torrents start folded so the panel stays a summary.
const FOLDED_FILES = 6;
const PRIORITIES = [
  { label: "Skip", value: "skip" },
  { label: "Normal", value: "normal" },
  { label: "High", value: "high" },
];
const HEADER =
  "mb-3 flex items-center justify-between gap-3 text-[12px] [&_h3]:text-[12.5px] [&_h3]:font-[650]";
const TABLE =
  "[&_td>small]:text-muted-foreground [&_th]:text-muted-foreground w-full min-w-[620px] border-separate border-spacing-0 text-left [&_tbody_tr:hover_td]:bg-(--surface-hover) [&_td]:h-[42px] [&_td]:border-b [&_td]:border-(--line-soft) [&_td]:px-3 [&_td]:py-1.5 [&_td]:align-middle [&_td]:text-[12.5px] [&_td]:text-(--text-secondary) [&_td>small]:mt-[3px] [&_td>small]:block [&_td>small]:text-[11px] [&_th]:sticky [&_th]:top-0 [&_th]:z-1 [&_th]:h-8 [&_th]:border-b [&_th]:border-(--line) [&_th]:bg-(--surface-subtle) [&_th]:px-3 [&_th]:text-[11px] [&_th]:font-medium [&_th]:whitespace-nowrap [&_tr:last-child_td]:border-b-0";
const MONO = "font-(family-name:--mono) whitespace-nowrap tabular-nums";

/** The torrent's files as a numbered track list with priority, playback and saving. */
export function DetailFiles({
  model: { setPriority, savingFile, downloadFile },
  torrent,
  busy,
  act,
  host,
}: Pick<DetailActionsProps, "torrent" | "busy" | "act"> & {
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
        <ol className="m-0 -mx-1.5 list-none p-0">
          {files.map((file) => {
            const play =
              (file.progress === 1 || torrent.status !== "paused") && playable.test(file.name);
            return (
              <li
                className="group/file grid grid-cols-[30px_minmax(0,1fr)_auto] items-center gap-2.5 rounded-[10px] px-1.5 py-2 hover:bg-(--surface-hover)"
                key={file.index}
              >
                {play ? (
                  <ActionTooltip>
                    <button
                      aria-label={`Play ${file.name}`}
                      className="grid size-[30px] place-items-center rounded-lg border border-(--line) bg-(--background) text-(--inbound) transition-colors duration-150 group-hover/file:border-transparent group-hover/file:bg-(--primary) group-hover/file:text-(--primary-foreground) focus-visible:border-transparent focus-visible:bg-(--primary) focus-visible:text-(--primary-foreground)"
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
                    className="text-muted-foreground grid size-[30px] place-items-center rounded-lg border border-(--line) bg-(--background)"
                  >
                    <Icon name="file" size={14} />
                  </span>
                )}
                <span className="flex min-w-0 flex-col gap-1">
                  <span
                    className="truncate text-[12.5px] font-medium"
                    title={host?.files[file.index]?.path ?? file.name}
                  >
                    {host?.files[file.index]?.path ?? file.name}
                  </span>
                  <span className="text-muted-foreground flex items-center gap-2 font-mono text-[11px] tabular-nums">
                    {percent(file.progress)}
                    {file.progress !== 1 && (
                      <Progress
                        aria-label={`Progress for ${file.name}`}
                        className="max-w-28 flex-1 **:data-[slot=progress-indicator]:bg-(--status) **:data-[slot=progress-track]:h-[3px] **:data-[slot=progress-track]:bg-(--progress-track)"
                        value={file.progress === null ? null : file.progress * 100}
                      />
                    )}
                    <span className="ml-auto pl-1">{bytes(file.length)}</span>
                  </span>
                </span>
                <span className="flex items-center gap-0.5">
                  {capabilities?.manage === true ? (
                    <Select
                      disabled={busy}
                      items={PRIORITIES}
                      onValueChange={(value) =>
                        void act(torrent.id, () =>
                          setPriority.mutateAsync(file.index, value as FilePriority),
                        )
                      }
                      value={file.priority}
                    >
                      <SelectTrigger
                        aria-label={`Priority for ${file.name}`}
                        className="data-[priority=skip]:text-muted-foreground h-6 rounded-full border-(--line) px-2 text-[10.5px] font-semibold text-(--text-secondary) data-[priority=high]:border-(--success-border) data-[priority=high]:bg-(--accent) data-[priority=high]:text-(--primary) data-[priority=skip]:line-through dark:bg-transparent"
                        data-priority={file.priority}
                        size="sm"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent alignItemWithTrigger={false}>
                        <SelectGroup>
                          {PRIORITIES.map((item) => (
                            <SelectItem key={item.value} value={item.value}>
                              {item.label}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                  ) : null}
                  {file.progress === 1 && (
                    <ActionTooltip>
                      <Button
                        aria-label={`Save ${file.name}`}
                        disabled={busy || savingFile !== null}
                        onClick={() => void downloadFile(file.index, file.name)}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <Icon name="download" />
                      </Button>
                    </ActionTooltip>
                  )}
                </span>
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
      {capabilities?.owner && host && torrent.files.length > 0 ? (
        <TorrentRenames act={act} busy={busy} host={host} key={torrent.id} />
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
      <div className={HEADER}>
        <h3>
          Trackers{" "}
          <span className="text-muted-foreground ml-1.5 font-medium tabular-nums">
            {host.trackers.length}
          </span>
        </h3>
        <div className="flex items-center gap-1.5">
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
      </div>
      {host.trackers.length ? (
        <div className="overflow-auto rounded-[10px] border border-(--line)">
          <table className={TABLE}>
            <thead>
              <tr>
                {["Tracker URL", "Status", "Sources", "Peers", "Last announce"].map((name) => (
                  <th key={name}>{name}</th>
                ))}
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {host.trackers.map((row) => (
                <tr key={row.url}>
                  <td className="max-w-[420px] wrap-anywhere" title={row.message ?? row.url}>
                    <Icon
                      className="text-muted-foreground mr-2 inline-block align-middle"
                      name="globe"
                      size={15}
                    />
                    <span className="text-foreground font-(family-name:--mono) text-[11.5px]">
                      {row.url}
                    </span>
                    {row.message !== null && <small>{row.message}</small>}
                  </td>
                  <td>
                    <Badge
                      className={cn(
                        "text-[11px]/[16px]",
                        row.status === "working" && "bg-(--inbound-soft) text-(--inbound)",
                      )}
                      variant={row.status === "error" ? "destructive" : "secondary"}
                    >
                      {trackerLabels[row.status]}
                    </Badge>
                  </td>
                  <td className={MONO}>{row.seeds ?? "—"}</td>
                  <td className={MONO}>{row.leeches ?? "—"}</td>
                  <td className={MONO}>
                    {row.lastAnnounce ? duration((Date.now() - row.lastAnnounce) / 1000) : "—"}
                    {row.interval !== null && <small>Interval: {duration(row.interval)}</small>}
                  </td>
                  <td>
                    <div className="flex items-center gap-1.5">
                      <ActionTooltip>
                        <Button
                          aria-label={`Edit ${row.url}`}
                          onClick={() => open({ torrent, type: "trackers" })}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        >
                          <Icon name="edit" size={15} />
                        </Button>
                      </ActionTooltip>
                      <ActionTooltip>
                        <Button
                          aria-label={`Remove ${row.url}`}
                          className="text-destructive hover:text-destructive aria-expanded:text-destructive"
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
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-muted-foreground px-4 py-10 text-center text-[12.5px] [&_button]:mx-auto [&_button]:mt-3 [&_button]:mb-0 [&_button]:block">
          No trackers. Discovery can use DHT or direct peers.
          <Button
            onClick={() => open({ torrent, type: "trackers" })}
            size="sm"
            type="button"
            variant="link"
          >
            Add a tracker
          </Button>
        </div>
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
      <div className={HEADER}>
        <h3>
          Connected peers{" "}
          <span className="text-muted-foreground ml-1.5 font-medium tabular-nums">
            {torrent.peers}
          </span>
        </h3>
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
        <div className="overflow-auto rounded-[10px] border border-(--line)">
          <table className={TABLE}>
            <thead>
              <tr>
                {[
                  "Address",
                  "Client",
                  "Transport",
                  "Download",
                  "Upload",
                  "Progress",
                  "Flags",
                  "Action",
                ].map((name) => (
                  <th key={name}>{name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {host.peerList.map((peer) => (
                <tr key={peer.id}>
                  <td className={MONO}>{peer.address}</td>
                  <td>{peer.client}</td>
                  {[
                    peer.transport,
                    speed(peer.downloadSpeed),
                    speed(peer.uploadSpeed),
                    peer.progress === null ? "—" : percent(peer.progress),
                  ].map((value, index) => (
                    <td className={MONO} key={index}>
                      {value}
                    </td>
                  ))}
                  <td
                    className={MONO}
                    title="I: interested; i: peer interested; C: upload choked; c: download choked"
                  >
                    {peer.flags}
                  </td>
                  <td>
                    <Button
                      aria-label={`Ban ${peer.address}`}
                      disabled={busy || !peer.ip}
                      onClick={() => {
                        if (peer.ip) {
                          const address = peer.ip.startsWith("::ffff:")
                            ? peer.ip.slice(7)
                            : peer.ip;
                          void act(torrent.id, () => ban.mutateAsync({ address }));
                        }
                      }}
                      size="sm"
                      title="Block this IP address for all torrents on this server"
                      type="button"
                      variant="outline"
                    >
                      Ban IP
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
    ["Downloaded", bytes(torrent.downloaded)],
    ["Uploaded", bytes(torrent.uploaded)],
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
