import { useMutation } from "@teyik0/furin/client";
import { useSetAtom } from "jotai";
import { DownloadIcon, PlayIcon, SearchIcon } from "lucide-react";
import { useState } from "react";

import type { AniListEntry, AniListMedia } from "../../api/modules/anilist/helpers/types";
import type { FeedRelease } from "../../api/modules/discovery/model";
import type { EpisodeSource } from "../../api/modules/linked-libraries/helpers/availability";
import type { LiveState } from "../../api/modules/torrents/helpers/projection";
import { bytes } from "../../components/format";
import { OptionSelect } from "../../components/option-select";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Checkbox } from "../../components/ui/checkbox";
import { Field, FieldLabel } from "../../components/ui/field";
import { Skeleton } from "../../components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip";
import type { AsyncAction as Action } from "../../hooks/use-async-action";
import { api } from "../../lib/client";
import { holdsEveryFile } from "../../lib/library-sort";
import { useRefresh } from "../../lib/navigation";
import { playSoundCue } from "../../lib/sound-cues";
import { globalSearchOpenAtom } from "../../state/workspace";

interface EpisodeRowProps {
  action: Action;
  busy: boolean;
  destinationId: string;
  entry: AniListMedia | AniListEntry;
  episode: number | null;
  localSources?: EpisodeSource[];
  releaseStatus: "searching" | "ready" | "failed";
  releases: FeedRelease[];
  remote: NonNullable<
    Awaited<ReturnType<(typeof api)["linked-libraries"]["availability"]["post"]>>["data"]
  >;
  torrents: LiveState["torrents"];
}

export function EpisodeRow({
  torrents,
  episode,
  releases,
  entry,
  destinationId,
  busy,
  releaseStatus,
  action,
  remote,
  localSources,
}: EpisodeRowProps) {
  const refresh = useRefresh();
  const openSearch = useSetAtom(globalSearchOpenAtom);
  const addRelease = useMutation(api.discover.add.post);
  const completeEpisode = useMutation((episodeNumber: number, isCompleted: boolean) =>
    api.anilist
      .entries({ mediaId: entry.mediaId })
      .episodes({ episode: episodeNumber })
      .put({ completed: isCompleted }),
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const torrentIds = new Set(torrents.map((download) => download.id));
  const release =
    releases.find((item) => `${item.sourceId}:${item.id}` === chosen) ??
    releases.find((item) => item.infoHash !== null && torrentIds.has(item.infoHash)) ??
    releases[0];
  const local = localSources?.find(
    (source) => source.episode === episode && torrents.some((item) => item.id === source.torrentId),
  );
  const torrent = torrents.find((item) => item.id === (local?.torrentId ?? release?.infoHash));
  const downloaded =
    torrent &&
    !torrent.storageIssue &&
    torrent.status !== "error" &&
    torrent.status !== "checking" &&
    (local?.progress === 1 || holdsEveryFile(torrent));
  const remoteMatches = remote.flatMap((item) =>
    item.sources
      .filter((source) => source.episode === episode)
      .map((source) => ({ ...source, connectionState: item.state, link: item.link })),
  );
  const sources = remoteMatches.filter(
    (source) =>
      source.connectionState === "available" &&
      (source.status === "playable" || source.status === "downloading"),
  );
  const listed = "progress" in entry;
  const completed = listed && episode !== null && entry.completedEpisodes.includes(episode);
  const label =
    episode === null ? "Pack / unnumbered release" : `Episode ${String(episode).padStart(2, "0")}`;
  return (
    <article className="border-border bg-background flex items-center gap-[18px] rounded-[7px] border p-[17px] max-[560px]:flex-wrap">
      <div className="text-muted-foreground w-9 shrink-0 text-[23px] font-[650] tabular-nums">
        {episode === null ? "—" : String(episode).padStart(2, "0")}
      </div>
      <div className="[&>span]:text-muted-foreground flex min-w-0 flex-1 flex-col gap-[5px] [&>span]:text-[11px]">
        <strong>{label}</strong>
        {sources.length ? (
          <span>
            Available on{" "}
            {sources
              .map((source) => source.link.name)
              .filter((name, index, all) => all.indexOf(name) === index)
              .join(", ")}
          </span>
        ) : null}
        {remoteMatches.length > 0 && sources.length === 0 ? (
          <span>
            {remoteMatches
              .map(
                (source) =>
                  `${source.link.name}: ${source.connectionState === "offline" ? "offline (last known file)" : source.status}`,
              )
              .join(", ")}
          </span>
        ) : null}
        {torrent || remoteMatches.length === 0 ? (
          torrent || releases.length || releaseStatus !== "searching" ? (
            <span>
              {torrent
                ? downloaded
                  ? "Downloaded"
                  : `${torrent.status} · ${torrent.progress === null ? "—" : `${(torrent.progress * 100).toFixed(1)}%`}`
                : releases.length
                  ? `${releases.length} release${releases.length === 1 ? "" : "s"} available`
                  : releaseStatus === "failed"
                    ? "Release search unavailable"
                    : "No release found"}
            </span>
          ) : (
            <Skeleton aria-hidden="true" className="h-3 w-32" />
          )
        ) : null}
        {release ? (
          <Tooltip>
            <TooltipTrigger className="max-w-[320px] truncate" render={<span />} tabIndex={0}>
              {release.title}
            </TooltipTrigger>
            <TooltipContent>{release.title}</TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      <div className="flex max-w-[45%] flex-col items-end gap-3 max-[560px]:max-w-full max-[560px]:basis-full max-[560px]:items-start max-[560px]:pl-[54px]">
        {releases.length > 1 ? (
          <OptionSelect
            ariaLabel={`Release for ${label}`}
            className="max-w-full"
            contentClassName="w-auto min-w-(--anchor-width) max-w-[min(640px,calc(100vw-48px))] [&_[data-slot=select-item]>:first-child]:block [&_[data-slot=select-item]>:first-child]:min-w-0 [&_[data-slot=select-item]>:first-child]:shrink [&_[data-slot=select-item]>:first-child]:overflow-hidden [&_[data-slot=select-item]>:first-child]:text-ellipsis"
            disabled={false}
            onValueChange={setChosen}
            options={releases.map((item) => ({
              label: `${item.sourceId} · ${item.resolution ?? "—"} · ${item.language ?? "—"} · ${item.title}`,
              value: `${item.sourceId}:${item.id}`,
            }))}
            value={release ? `${release.sourceId}:${release.id}` : ""}
          />
        ) : release ? (
          <div className="flex flex-wrap items-center justify-end gap-[9px]">
            <Badge variant="outline">{release.sourceId}</Badge>
            <span className="text-muted-foreground text-[10px]">
              {release.resolution ?? "—"} · {release.language ?? "—"} · {bytes(release.size)} ·{" "}
              {release.seeders ?? "—"} seeds
            </span>
          </div>
        ) : null}
        <div className="flex items-center gap-4 max-[560px]:flex-wrap">
          {sources.map((source) => (
            <Button
              aria-label={`Watch ${source.fileName} on ${source.link.name}`}
              key={`${source.link.id}:${source.torrentId}:${source.fileIndex}`}
              onClick={() => {
                const query = new URLSearchParams({
                  episode: String(episode),
                  file: String(source.fileIndex),
                  link: source.link.id,
                  media: String(entry.mediaId),
                  torrent: source.torrentId,
                });
                window.location.assign(`/player/remote?${query}`);
              }}
              size="sm"
              title={`${source.fileName} · ${source.resolution ?? "Unknown quality"} · ${source.match === "title" ? "Matched by title" : "Exact release"}`}
              variant="secondary"
            >
              <PlayIcon data-icon="inline-start" />
              Watch on {source.link.name}
              {sources.length > 1 && source.resolution ? ` · ${source.resolution}` : ""}
            </Button>
          ))}
          {torrent ? (
            <Badge variant="secondary">{downloaded ? "Downloaded" : torrent.status}</Badge>
          ) : release ? (
            <Button
              disabled={busy || !destinationId}
              onClick={() =>
                action(async () => {
                  await addRelease.mutateAsync({
                    destinationId,
                    id: release.id,
                    paused: false,
                    sourceId: release.sourceId,
                  });
                  playSoundCue("added");
                  await refresh();
                })
              }
              size="sm"
            >
              <DownloadIcon data-icon="inline-start" />
              Download
            </Button>
          ) : null}
          {!(release || torrent) && sources.length === 0 && releaseStatus !== "searching" ? (
            <Button
              aria-label={`Search manually for ${entry.title}, ${label.toLowerCase()}`}
              onClick={() =>
                openSearch({
                  destinationId,
                  query: `${entry.title}${episode === null ? "" : ` ${String(episode).padStart(2, "0")}`}`,
                })
              }
              size="sm"
              variant="outline"
            >
              <SearchIcon data-icon="inline-start" />
              Search manually
            </Button>
          ) : null}
          {episode === null ? null : (
            <Field className="w-auto" orientation="horizontal">
              <Checkbox
                aria-label={`Mark ${label} completed`}
                checked={completed}
                disabled={busy || !listed}
                id={`anime-episode-${episode}`}
                onCheckedChange={(checked) =>
                  action(async () => {
                    await completeEpisode.mutateAsync(episode, checked === true);
                    await refresh();
                  })
                }
              />
              <FieldLabel className="text-[11px]" htmlFor={`anime-episode-${episode}`}>
                Completed
              </FieldLabel>
            </Field>
          )}
        </div>
      </div>
    </article>
  );
}
