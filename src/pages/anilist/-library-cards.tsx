import type { PreviewCard } from "@base-ui/react/preview-card";
import { ZapIcon } from "lucide-react";
import { useCallback, useRef } from "react";
import { flushSync } from "react-dom";

import type {
  AniListEntry,
  AniListMedia,
  AniListStatus,
} from "../../api/modules/anilist/helpers/types";
import { AniListCover } from "../../components/anilist/cover";
import { aniListStatusLabel } from "../../components/anilist/status";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../../components/ui/hover-card";
import { formatLabel } from "./-library-filters";
import { aniListMediaColors, AniListMediaInfo, animeAiringLabel } from "./-media-info";

export function AnimeRow({
  entry,
  onOpen,
  now,
}: {
  entry: AniListMedia | AniListEntry;
  onOpen: () => void;
  now: number;
}) {
  return (
    <button
      aria-description={"status" in entry ? aniListStatusLabel(entry.status) : undefined}
      aria-label={`View episodes for ${entry.title}`}
      className="text-foreground [&:hover_strong]:text-primary [&>svg]:text-primary grid grid-cols-[44px_minmax(0,1fr)_150px_120px_150px_20px] items-center gap-[18px] rounded-[8px] border-0 bg-(--panel) py-2 pr-4 pl-2 text-left shadow-[0_4px_14px_var(--panel-shadow)] max-[851px]:grid-cols-[44px_minmax(0,1fr)_110px_20px] [&>svg]:size-4"
      onClick={onOpen}
      type="button"
    >
      <span className="bg-muted text-muted-foreground grid h-[62px] w-11 place-items-center overflow-hidden rounded-[5px] [&_img]:size-full [&_img]:object-cover [&_svg]:size-[18px]">
        <AniListCover src={entry.coverImage} />
      </span>
      <span className="flex min-w-0 flex-col gap-1">
        <strong className="truncate text-[13.5px] font-[650]">
          {"status" in entry ? <AniListStatusDot status={entry.status} /> : null}
          {entry.title}
        </strong>
        <small className="text-muted-foreground text-[12px]">
          {entry.genres.slice(0, 3).join(" · ") || "—"}
        </small>
      </span>
      <span className="text-muted-foreground text-[12px] max-[851px]:hidden">
        {entry.format ? formatLabel(entry.format) : "—"} · {entry.seasonYear ?? "—"}
      </span>
      <span className="text-muted-foreground text-[12px] max-[851px]:hidden">
        {animeAiringLabel(entry, now)}
      </span>
      {"progress" in entry ? (
        <span className="flex flex-col gap-1.5 text-[12px] text-(--text-secondary) tabular-nums">
          <span>
            {entry.progress} / {entry.episodes ?? "—"}
          </span>
          <span className="block h-1 overflow-hidden rounded-full bg-(--progress-track)">
            <i
              className="bg-primary block h-full"
              style={{
                width: `${entry.episodes ? Math.min(100, (entry.progress / entry.episodes) * 100) : 0}%`,
              }}
            />
          </span>
        </span>
      ) : (
        <span>
          {entry.averageScore === null || entry.averageScore === undefined
            ? "—"
            : `${entry.averageScore}%`}
        </span>
      )}
      {"automationId" in entry && entry.automationId ? (
        <ZapIcon aria-label="Custom automation" />
      ) : (
        <span />
      )}
    </button>
  );
}

export function AnimeCard({
  entry,
  onOpen,
  now,
}: {
  entry: AniListMedia | AniListEntry;
  onOpen: () => void;
  now: number;
}) {
  const previewActions = useRef<PreviewCard.Root.Actions | null>(null);
  const scrollController = useRef<AbortController | null>(null);
  // Aborting on unmount: the scroll subscription is opened and closed from onOpenChange, but an
  // open preview can still be listening when the card leaves the DOM.
  const detachScroll = useCallback(
    () => () => {
      scrollController.current?.abort();
      scrollController.current = null;
    },
    [],
  );
  const closePreview = () => flushSync(() => previewActions.current?.close());
  return (
    <HoverCard
      actionsRef={previewActions}
      onOpenChange={(open) => {
        scrollController.current?.abort();
        scrollController.current = null;
        if (open) {
          const controller = new AbortController();
          scrollController.current = controller;
          window.addEventListener("scroll", closePreview, {
            capture: true,
            signal: controller.signal,
          });
        }
      }}
    >
      <HoverCardTrigger
        closeDelay={0}
        delay={0}
        onMouseLeave={closePreview}
        ref={detachScroll}
        render={
          <button
            aria-description={
              "status" in entry
                ? `${aniListStatusLabel(entry.status)} · ${entry.progress} / ${entry.episodes ?? "—"} watched`
                : undefined
            }
            aria-label={`View episodes for ${entry.title}`}
            className="flex min-w-0 cursor-pointer flex-col gap-2.5 border-0 bg-transparent p-0 text-left text-(--text-secondary) outline-offset-[6px] [--anime-media-text:var(--anime-media-text-light)] hover:text-(--anime-media-text) focus-visible:text-(--anime-media-text) data-popup-open:text-(--anime-media-text) dark:[--anime-media-text:var(--anime-media-text-dark)]"
            onClick={onOpen}
            style={aniListMediaColors(entry.coverColor)}
            type="button"
          />
        }
      >
        <div className="bg-card [&>svg]:text-muted-foreground relative grid aspect-[5/7] w-full place-items-center overflow-hidden rounded-[4px] shadow-[0_4px_14px_var(--panel-shadow)] [&>img]:absolute [&>img]:inset-0 [&>img]:size-full [&>img]:object-cover [&>svg]:size-[42px]">
          <AniListCover src={entry.coverImage} />
          {"automationId" in entry && entry.automationId ? (
            <span
              className="bg-popover text-popover-foreground absolute right-2.5 bottom-2.5 grid size-7 place-items-center rounded-full"
              title="Custom automation"
            >
              <ZapIcon aria-label="Custom automation" className="size-3.5" />
            </span>
          ) : null}
        </div>
        <strong className="line-clamp-2 text-[14px] leading-[1.6] font-semibold [transition:color_150ms] group-data-[view=compact]/media-grid:text-[12px] motion-reduce:transition-none">
          {"status" in entry ? <AniListStatusDot status={entry.status} /> : null}
          {entry.title}
        </strong>
      </HoverCardTrigger>
      <HoverCardContent
        align="start"
        alignOffset={5}
        className="w-[min(290px,calc(100vw-32px))] animate-none rounded-[6px] bg-(--anime-preview-surface) p-6 text-(--anime-preview-heading) shadow-[0_14px_30px_#00050f26,0_4px_4px_#00050f0d] ring-0 transition-none before:absolute before:top-[15%] before:h-0 before:w-0 before:border-y-4 before:border-y-transparent before:content-[''] data-closed:invisible data-closed:animate-none data-open:animate-none data-[side=bottom]:before:hidden data-[side=left]:before:-right-1.5 data-[side=left]:before:border-l-[6px] data-[side=left]:before:border-l-(--anime-preview-surface) data-[side=right]:before:-left-1.5 data-[side=right]:before:border-r-[6px] data-[side=right]:before:border-r-(--anime-preview-surface) data-[side=top]:before:hidden"
        side="right"
        sideOffset={18}
      >
        <AniListMediaInfo media={entry} now={now} />
      </HoverCardContent>
    </HoverCard>
  );
}

export function AniListStatusDot({ status }: { status: AniListStatus }) {
  const label = aniListStatusLabel(status);
  return (
    <span
      aria-label={label}
      className="mr-2 inline-block size-3 rounded-full align-[-1px] group-data-[view=compact]/media-grid:mr-1.5 group-data-[view=compact]/media-grid:size-[9px] data-[status=COMPLETED]:bg-(--anime-status-completed) data-[status=CURRENT]:bg-(--anime-status-watching) data-[status=DROPPED]:bg-(--anime-status-dropped) data-[status=PAUSED]:bg-(--anime-status-paused) data-[status=PLANNING]:bg-(--anime-status-planning) data-[status=REPEATING]:bg-(--anime-status-repeating)"
      data-status={status}
      role="img"
      title={label}
    />
  );
}
