import { useQuery } from "@teyik0/furin/client";
import { cn } from "cn";
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
  DownloadIcon,
  FileIcon,
  FilePlayIcon,
  FolderIcon,
  FolderOpenIcon,
  ListTreeIcon,
  PlusIcon,
  Rows2Icon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import { useState } from "react";

import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import { filters, statusFilters } from "../hooks/use-torrent-library";
import { api } from "../lib/client";
import { librarySorts, selectedSize } from "../lib/library-sort";
import { ActionTooltip } from "./action-tooltip";
import {
  bytes,
  duration,
  percent,
  ratio,
  RELEASE_MARKER,
  repairLabel,
  speed,
  torrentStatusLabel,
  waitingToSeedReason,
} from "./format";
import { Icon } from "./icon";
import { OptionSelect } from "./option-select";
import { StatusGlyph } from "./status-glyph";
import type { LibraryModel, LibraryRow } from "./torrent-library-grid";
import { GridPart, LibraryGrid, SelectCell } from "./torrent-library-grid";
import { TorrentLibraryMenuTrigger } from "./torrent-menu";
import { TruncatedText } from "./truncated-text";
import { Button } from "./ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "./ui/empty";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "./ui/input-group";
import { Progress } from "./ui/progress";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

const bulkActions = [
  ["pause", "pause", "Pause"],
  ["resume", "play", "Resume"],
] as const;

const SEGMENTS = "gap-0.5 rounded-xl border border-(--line) bg-(--soft) p-[3px]";
const SEGMENT =
  "text-(--text-secondary) hover:text-foreground aria-pressed:text-foreground h-[26px] min-w-0 gap-1.5 rounded-[8px] px-2.5 text-[12px] font-medium hover:bg-transparent aria-pressed:bg-(--panel) aria-pressed:shadow-[0_1px_2px_#0000001f,inset_0_0_0_1px_var(--line)]";

export function TorrentLibraryToolbar({ model }: { model: LibraryModel }) {
  const {
    filter,
    setFilter,
    search,
    setSearch,
    sort,
    setSort,
    pending,
    scoped,
    counts,
    torrents,
    manage,
    runBulk,
  } = model;
  const descending = sort.direction === "desc";
  return (
    // One stable row: only the status chips shrink and scroll, so new statuses never reflow it.
    <div className="flex shrink-0 items-center gap-2 px-5 pb-3 max-md:px-3 @max-[1100px]/main:flex-wrap">
      <ToggleGroup
        aria-label="Torrents by status"
        className={cn(
          SEGMENTS,
          "min-w-0 [scrollbar-width:none] overflow-x-auto @max-[1100px]/main:hidden",
        )}
        onValueChange={(values) => setFilter((values[0] as typeof filter | undefined) ?? "all")}
        size="sm"
        value={[filter]}
      >
        {[
          { count: scoped.length, id: "all", label: "All" } as const,
          ...statusFilters
            .filter((item) => counts[item.id] > 0 || filter === item.id)
            .map((item) => ({ ...item, count: counts[item.id] })),
        ].map((item) => (
          <ToggleGroupItem
            className={cn(
              SEGMENT,
              "[&>b]:text-muted-foreground shrink-0 [&>b]:font-mono [&>b]:text-[10.5px] [&>b]:font-medium [&>b]:tabular-nums",
            )}
            data-status={item.id === "all" ? undefined : item.id}
            key={item.id}
            value={item.id}
          >
            {item.id !== "all" && (
              <i aria-hidden="true" className="size-[7px] rounded-full bg-(--status)" />
            )}
            {item.label} <b>{item.count}</b>
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <InputGroup className="ml-auto h-8 w-[230px] min-w-[120px] flex-[0_1000_230px] rounded-[10px] border-(--line) bg-(--panel) @max-[1100px]/main:ml-0 @max-[1100px]/main:flex-1 dark:bg-(--panel) [&_input::-webkit-search-cancel-button]:hidden">
        <InputGroupInput
          aria-label="Filter torrents, categories or tags"
          className="text-[12.5px]"
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Filter by name, category or tag…"
          type="search"
          value={search}
        />
        <InputGroupAddon align="inline-start">
          <SearchIcon />
        </InputGroupAddon>
        {search.length > 0 && (
          <InputGroupAddon align="inline-end">
            <ActionTooltip>
              <InputGroupButton
                aria-label="Clear search"
                onClick={() => setSearch("")}
                size="icon-xs"
              >
                <XIcon />
              </InputGroupButton>
            </ActionTooltip>
          </InputGroupAddon>
        )}
      </InputGroup>
      <div
        className={cn(
          "flex shrink-0 items-center gap-1.5 @max-[1100px]/main:order-last @max-[1100px]/main:grid @max-[1100px]/main:w-full @max-[1100px]/main:grid-cols-[repeat(4,minmax(0,1fr))_auto] @max-[1100px]/main:*:data-[slot=select-trigger]:w-full @max-[1100px]/main:*:data-[slot=select-trigger]:min-w-0 @max-[480px]/main:grid-cols-[repeat(2,minmax(0,1fr))_auto]",
          "*:data-[slot=select-trigger]:h-8 *:data-[slot=select-trigger]:rounded-[10px] *:data-[slot=select-trigger]:border-(--line) *:data-[slot=select-trigger]:bg-transparent *:data-[slot=select-trigger]:px-2.5 *:data-[slot=select-trigger]:text-[12px] *:data-[slot=select-trigger]:font-medium *:data-[slot=select-trigger]:text-(--text-secondary) *:data-[slot=select-trigger]:hover:bg-(--panel) *:data-[slot=select-trigger]:data-popup-open:bg-(--panel) dark:*:data-[slot=select-trigger]:bg-transparent dark:*:data-[slot=select-trigger]:hover:bg-(--panel)",
        )}
      >
        <OptionSelect
          ariaLabel="Filter torrents by category"
          className="w-auto shrink-0"
          onValueChange={model.setCategoryFilter}
          options={[
            { label: "All categories", value: "all" },
            { label: "Uncategorized", value: "none" },
            ...model.destinations.map((destination) => ({
              label: destination.name,
              value: destination.id,
            })),
          ]}
          value={model.categoryFilter}
        />
        <OptionSelect
          ariaLabel="Filter torrents by tag"
          className="w-auto shrink-0 @max-[480px]/main:col-span-2"
          onValueChange={model.setTagFilter}
          options={[
            { label: "All tags", value: "all" },
            { label: "Untagged", value: "none" },
            ...model.tags.map((tag) => ({ label: tag, value: `tag:${tag}` })),
          ]}
          value={model.tagFilter}
        />
        <Select
          items={filters.map((item) => ({ label: item.label, value: item.id }))}
          onValueChange={(value) => {
            if (value !== null) {
              setFilter(value);
            }
          }}
          value={filter}
        >
          <SelectTrigger
            aria-label="Filter torrents by status"
            className="hidden shrink-0 @max-[1100px]/main:inline-flex"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            <SelectGroup>
              {filters.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <Select
          items={librarySorts}
          onValueChange={(value) => {
            const next = librarySorts.find((item) => item.value === value);
            if (next) {
              setSort({ direction: next.initial, key: next.value });
            }
          }}
          value={sort.key}
        >
          <SelectTrigger aria-label="Sort torrents" className="shrink-0">
            <ArrowUpDownIcon className="size-3.5" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            <SelectGroup>
              {librarySorts.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <ActionTooltip>
          <Button
            aria-label={descending ? "Sort ascending" : "Sort descending"}
            className="size-8 rounded-[10px] border-(--line) bg-transparent text-(--text-secondary) hover:bg-(--panel) dark:bg-transparent dark:hover:bg-(--panel)"
            onClick={() => setSort({ ...sort, direction: descending ? "asc" : "desc" })}
            size="icon-sm"
            type="button"
            variant="outline"
          >
            {descending ? <ArrowDownIcon /> : <ArrowUpIcon />}
          </Button>
        </ActionTooltip>
      </div>
      <ToggleGroup
        aria-label="Library view"
        className={cn(SEGMENTS, "shrink-0")}
        onValueChange={(values) => {
          if (values[0]) {
            model.setView(values[0] as typeof model.view);
          }
        }}
        size="sm"
        value={[model.view]}
      >
        {(
          [
            ["list", Rows2Icon],
            ["tree", ListTreeIcon],
          ] as const
        ).map(([value, ViewIcon]) => (
          <ToggleGroupItem
            aria-label={value === "tree" ? "Tree view" : "List view"}
            className={cn(SEGMENT, "w-8 px-0")}
            key={value}
            value={value}
          >
            <ViewIcon />
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {manage ? (
        <span className="flex shrink-0 items-center gap-0.5">
          {bulkActions.map(([action, icon, label]) => (
            <ActionTooltip key={action}>
              <Button
                aria-label={`${label} all`}
                className="text-muted-foreground hover:text-foreground size-8 rounded-[10px]"
                disabled={pending.has("bulk") || !torrents.length}
                onClick={() => void runBulk({ action, ids: torrents.map((torrent) => torrent.id) })}
                size="icon-sm"
                type="button"
                variant="ghost"
              >
                <Icon name={icon} size={15} />
              </Button>
            </ActionTooltip>
          ))}
        </span>
      ) : null}
    </div>
  );
}

// Rows are grouped by what they are doing; the chosen sort applies inside each group.
const GROUPS = ["Active", "Seeding", "Idle"] as const;
const groupOf = (torrent: LibraryTorrent) =>
  torrent.status === "seeding"
    ? "Seeding"
    : torrent.status === "paused" || (torrent.status === "idle" && torrent.progress === 1)
      ? "Idle"
      : "Active";
const SEPARATOR = (
  <span aria-hidden="true" className="size-[3px] shrink-0 rounded-full bg-current opacity-50" />
);
const ROW =
  "group/row absolute inset-x-0 isolate flex items-center transition-[background-color,box-shadow] duration-150 ease-[ease] outline-none [--reveal:0] hover:bg-(--surface-hover) focus-visible:ring-2 focus-visible:ring-(--ring) focus-visible:ring-inset aria-selected:bg-accent aria-selected:hover:bg-accent";
const REVEAL =
  "hover:[--reveal:1] focus-visible:[--reveal:1] has-focus-visible:[--reveal:1] has-data-popup-open:[--reveal:1]";
const OPENED =
  "shadow-(--raised-shadow) not-aria-selected:bg-(--panel) after:absolute after:-left-1.5 after:w-[3px] after:rounded-[3px] after:bg-(--status)";
const ROW_FACT = "contents max-w-full items-center gap-x-2 @max-[420px]/library:flex";
const STRETCHED = "before:absolute before:inset-0 before:rounded-[inherit]";
const LIST_ROW_HEIGHT = 62;
const HEADING_HEIGHT = 38;
const TREE_ROW_HEIGHT = 36;
const FILE_HEIGHT = 28;

function VerificationState({ torrent }: { torrent: LibraryTorrent }) {
  if (torrent.awaitingVerification) {
    return (
      <span
        className="text-muted-foreground shrink-0 text-[11.5px] font-semibold"
        title="Files are checked one torrent at a time. Quitting Tofu stops the running check and cancels those still waiting."
      >
        Waiting to verify
      </span>
    );
  }
  return torrent.verificationError === null || torrent.status === "checking" ? null : (
    <span
      className="text-destructive shrink-0 text-[11.5px] font-semibold"
      title={torrent.verificationError}
    >
      Verification failed
    </span>
  );
}

function splitRelease(name: string) {
  const marker = RELEASE_MARKER.exec(name);
  const split = marker && marker.index > 0 ? marker.index : name.length;
  return [name.slice(0, split), name.slice(split)] as const;
}

function torrentRow(torrent: LibraryTorrent, height: number) {
  return { height, key: torrent.id, kind: "torrent", torrent } as const;
}

export function TorrentLibraryList({ model }: { model: LibraryModel }) {
  const { activeDestination, destinations, manage, selectedId, sort, torrents } = model;
  if (!torrents.length) {
    return <LibraryEmpty model={model} />;
  }
  const names = new Map(destinations.map((destination) => [destination.id, destination.name]));
  const groups = Map.groupBy(torrents, groupOf);
  // Queue order is one sequence across states, so it is never split into groups.
  const rows: LibraryRow[] =
    sort.key === "queue"
      ? torrents.map((torrent) => torrentRow(torrent, LIST_ROW_HEIGHT))
      : GROUPS.flatMap((name) => {
          const items = groups.get(name) ?? [];
          return items.length === 0
            ? []
            : [
                {
                  count: items.length,
                  height: HEADING_HEIGHT,
                  key: `group:${name}`,
                  kind: "heading" as const,
                  name,
                },
                ...items.map((torrent) => torrentRow(torrent, LIST_ROW_HEIGHT)),
              ];
        });
  return (
    <LibraryGrid model={model} rows={rows}>
      {(row, context) => {
        if (row.kind === "heading") {
          return (
            <div className="absolute inset-x-0" key={row.key} {...context.props}>
              <GridPart aria-colspan={3} role="gridcell">
                <h2 className="text-muted-foreground flex items-center gap-2 px-2 pt-3.5 pb-1.5 text-[11px] font-semibold tracking-[0.06em] uppercase">
                  {row.name}
                  <span className="font-mono font-normal tabular-nums">{row.count}</span>
                  <span aria-hidden="true" className="h-px flex-1 bg-(--line)" />
                </h2>
              </GridPart>
            </div>
          );
        }
        if (row.kind !== "torrent") {
          return null;
        }
        const { torrent } = row;
        const [title, release] = splitRelease(torrent.name);
        const destinationName = names.get(torrent.destinationId);
        const downloading = torrent.status === "downloading";
        return (
          <div
            key={row.key}
            {...context.props}
            className={cn(
              ROW,
              "h-[61px] rounded-xl",
              manage && REVEAL,
              selectedId === torrent.id && cn(OPENED, "after:inset-y-3.5"),
            )}
            data-status={torrent.status}
            style={
              {
                ...context.props.style,
                "--progress": `${(torrent.progress ?? 0) * 100}%`,
              } as CSSProperties
            }
          >
            {downloading || torrent.status === "checking" ? (
              <span
                aria-hidden="true"
                className="progress-wash absolute inset-0 -z-1 rounded-[inherit]"
              />
            ) : null}
            <GridPart className="shrink-0 pl-2.5" role="gridcell">
              <SelectCell
                className="size-9"
                context={context}
                ids={[torrent.id]}
                label={`Select ${torrent.name}`}
                model={model}
              >
                <StatusGlyph progress={torrent.progress} size={36} status={torrent.status} />
              </SelectCell>
            </GridPart>
            <GridPart className="min-w-0 flex-1" role="gridcell">
              <button
                className={cn(
                  "text-foreground grid w-full min-w-0 grid-cols-[minmax(0,1fr)_150px] items-center gap-3.5 border-0 bg-transparent py-2.5 pl-3.5 text-left @max-[560px]/library:grid-cols-[minmax(0,1fr)] @max-[560px]/library:pl-2.5",
                  STRETCHED,
                )}
                onClick={(event) => context.press(event, torrent)}
                tabIndex={-1}
                type="button"
              >
                <span className="min-w-0">
                  <TruncatedText
                    className="relative block truncate text-[13.5px] font-semibold tracking-[-0.01em]"
                    text={torrent.name}
                  >
                    {title}
                    <span className="text-muted-foreground font-normal">{release}</span>
                  </TruncatedText>
                  <span className="text-muted-foreground mt-[3px] flex min-w-0 items-center gap-2 overflow-hidden text-[11.5px] whitespace-nowrap">
                    <span
                      className="relative max-w-[45%] shrink-0 truncate font-semibold text-(--status)"
                      title={torrent.waitingToSeed ? waitingToSeedReason : undefined}
                    >
                      {torrentStatusLabel(torrent)}
                    </span>
                    <VerificationState torrent={torrent} />
                    <span className="contents h-[1lh] min-w-0 flex-wrap gap-x-2 overflow-hidden @max-[420px]/library:flex">
                      {activeDestination === null ? (
                        <span className={ROW_FACT}>
                          {SEPARATOR}
                          <span
                            className="max-w-[35%] shrink-0 truncate @max-[420px]/library:max-w-full @max-[420px]/library:shrink"
                            title={destinationName}
                          >
                            {destinationName ?? "—"}
                          </span>
                        </span>
                      ) : null}
                      <span className={ROW_FACT}>
                        {SEPARATOR}
                        <span className="min-w-0 truncate font-mono tabular-nums">
                          {torrent.downloaded === null ||
                          torrent.progress === 1 ||
                          torrent.selected.length === 0
                            ? bytes(selectedSize(torrent))
                            : `${bytes(torrent.selected.downloaded)} of ${bytes(torrent.selected.length)}`}
                        </span>
                      </span>
                    </span>
                    {torrent.tags.length ? (
                      <span
                        className="flex h-[18px] min-w-0 shrink-[1000] flex-wrap gap-x-1 overflow-hidden @max-[560px]/library:hidden"
                        title={torrent.tags.join(", ")}
                      >
                        {torrent.tags.map((tag) => (
                          <span
                            className="h-[18px] shrink-0 rounded-[5px] border border-(--line) bg-(--soft) px-1.5 text-[10.5px]/4 text-(--text-secondary)"
                            key={tag}
                          >
                            {tag}
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className="flex flex-col gap-1.5 @max-[560px]/library:hidden">
                  <span className="text-muted-foreground flex justify-between font-mono text-[11.5px] tabular-nums">
                    <b className="text-foreground font-medium">{percent(torrent.progress)}</b>
                    {downloading ? (
                      <span>
                        {torrent.seeds} seed{torrent.seeds === 1 ? "" : "s"}
                      </span>
                    ) : null}
                  </span>
                  <Progress
                    aria-label={`Progress for ${torrent.name}`}
                    className={cn(
                      "**:data-[slot=progress-indicator]:rounded-full **:data-[slot=progress-indicator]:bg-(--status) **:data-[slot=progress-indicator]:duration-800 **:data-[slot=progress-track]:h-1 **:data-[slot=progress-track]:bg-(--progress-track)",
                      downloading && "**:data-[slot=progress-indicator]:sheen",
                    )}
                    value={torrent.progress === null ? null : torrent.progress * 100}
                  />
                </span>
              </button>
            </GridPart>
            <TorrentActions
              className="w-[136px] pr-3 pl-1.5 @max-[420px]/library:w-[108px]"
              model={model}
              tabIndex={context.controlTabIndex}
              torrent={torrent}
            >
              {torrent.storageIssue ? (
                <>
                  <b className="text-destructive font-semibold">Repair</b>
                  <small className="max-w-full truncate @max-[420px]/library:hidden">
                    {torrentStatusLabel(torrent)}
                  </small>
                </>
              ) : torrent.status === "error" ? (
                <b className="text-destructive font-semibold">Error</b>
              ) : torrent.status === "seeding" ? (
                <>
                  <b className="text-(--outbound)">↑ {speed(torrent.uploadSpeed)}</b>
                  <small>ratio {ratio(torrent.ratio)}</small>
                </>
              ) : torrent.status === "paused" ? (
                <small>—</small>
              ) : torrent.status === "checking" ? (
                <small>Verifying…</small>
              ) : torrent.status === "queued" ? (
                <small>{torrentStatusLabel(torrent)}</small>
              ) : torrent.status === "moving" ? (
                <small>Moving…</small>
              ) : (
                <>
                  <b className="text-(--inbound)">↓ {speed(torrent.downloadSpeed)}</b>
                  <small>
                    {torrent.eta === null ? (
                      "—"
                    ) : (
                      <>
                        {duration(torrent.eta)}
                        <span className="@max-[420px]/library:hidden"> left</span>
                      </>
                    )}
                  </small>
                </>
              )}
            </TorrentActions>
          </div>
        );
      }}
    </LibraryGrid>
  );
}

function LibraryEmpty({ model }: { model: LibraryModel }) {
  const { add, filter, search } = model;
  return (
    <Empty className="min-h-[220px] flex-1 p-8">
      <EmptyHeader>
        <EmptyMedia
          className="bg-accent text-primary size-[52px] rounded-[16px] [&_svg]:size-6!"
          variant="icon"
        >
          {search ? <SearchIcon /> : <DownloadIcon />}
        </EmptyMedia>
        <EmptyTitle className="text-[16px]/5 font-[650]">
          {search || filter !== "all" ? "No torrents here" : "Your next download starts here."}
        </EmptyTitle>
        <EmptyDescription className="text-[12.5px]/relaxed">
          {search || filter !== "all"
            ? "Try another filter or search."
            : "Add a magnet link or a .torrent file. Tofu takes care of the rest."}
        </EmptyDescription>
      </EmptyHeader>
      {!search && filter === "all" && (
        <EmptyContent>
          <Button onClick={add} variant="outline">
            <PlusIcon data-icon="inline-start" />
            Add my first torrent
          </Button>
        </EmptyContent>
      )}
    </Empty>
  );
}

/** The live transfer summary, swapped for pause, resume or repair and remove buttons on row hover for precise pointers. */
function TorrentActions({
  children,
  className,
  model,
  tabIndex,
  torrent,
}: {
  children: ReactNode;
  className: string;
  model: LibraryModel;
  tabIndex: 0 | -1;
  torrent: LibraryTorrent;
}) {
  const { act, manage, pause, pending, repair, resume, setModal } = model;
  const stopped = torrent.status === "paused" || torrent.status === "error";
  return (
    <GridPart
      className={cn(
        "grid shrink-0 grid-cols-[minmax(0,1fr)] items-center justify-items-end *:[grid-area:1/1]",
        className,
      )}
      role="gridcell"
    >
      <span className="[&_small]:text-muted-foreground pointer-events-none flex max-w-full flex-col items-end text-right text-[12px] whitespace-nowrap tabular-nums transition-[opacity,translate] duration-150 ease-[ease] not-pointer-coarse:translate-x-[calc(var(--reveal)*-6px)] not-pointer-coarse:opacity-[calc(1-var(--reveal))] [&_b]:font-mono [&_b]:font-medium [&_small]:font-mono [&_small]:text-[11px]">
        {children}
      </span>
      {manage ? (
        <span className="relative z-1 flex gap-0.5 transition-[opacity,translate] duration-150 ease-[ease] not-pointer-coarse:translate-x-[calc((1-var(--reveal))*6px)] not-pointer-coarse:opacity-(--reveal) pointer-coarse:hidden">
          <ActionTooltip>
            <Button
              aria-label={`${torrent.storageIssue ? repairLabel(torrent.storageIssue) : stopped ? "Resume" : "Pause"} ${torrent.name}`}
              className="[&:not(:hover,:focus-visible)]:text-muted-foreground"
              disabled={pending.has(torrent.id)}
              onClick={() =>
                void act(torrent.id, () =>
                  torrent.storageIssue
                    ? repair.mutateAsync(torrent.id)
                    : stopped
                      ? resume.mutateAsync(torrent.id)
                      : pause.mutateAsync(torrent.id),
                )
              }
              size="icon-sm"
              tabIndex={tabIndex}
              type="button"
              variant="ghost"
            >
              <Icon name={stopped ? "play" : "pause"} size={15} />
            </Button>
          </ActionTooltip>
          <ActionTooltip>
            <Button
              aria-label={`Remove ${torrent.name}`}
              className="hover:text-destructive focus-visible:text-destructive [&:not(:hover,:focus-visible)]:text-muted-foreground hover:bg-(--danger-soft) focus-visible:bg-(--danger-soft) dark:hover:bg-(--danger-soft)"
              onClick={() => setModal({ torrents: [torrent], type: "remove" })}
              size="icon-sm"
              tabIndex={tabIndex}
              type="button"
              variant="ghost"
            >
              <Icon name="trash" size={15} />
            </Button>
          </ActionTooltip>
          <TorrentLibraryMenuTrigger tabIndex={tabIndex} torrent={torrent} />
        </span>
      ) : null}
    </GridPart>
  );
}

const videoFile = /\.(?:avi|m2ts|m4v|mkv|mov|mp4|mpe?g|ts|webm|wmv)$/iu;
const indentGuide =
  "relative w-5 shrink-0 self-stretch before:absolute before:inset-y-0 before:left-[9.5px] before:border-(--line) before:border-l";
const DISCLOSURE = "text-muted-foreground relative z-1 size-5";

/** The thread folders as tree roots, their torrents as nodes, and each torrent's files on demand. */
export function TorrentLibraryTree({ model }: { model: LibraryModel }) {
  const { activeDestination, destinations, host, manage, selectedId, torrents } = model;
  // Thread folders start expanded and torrents collapsed; the set holds nodes flipped from that.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (key: string) =>
    setToggled((previous) => {
      const next = new Set(previous);
      if (!next.delete(key)) {
        next.add(key);
      }
      return next;
    });
  if (!torrents.length) {
    return <LibraryEmpty model={model} />;
  }
  const folders = Map.groupBy(torrents, (torrent) => torrent.destinationId);
  const rows: LibraryRow[] = destinations
    .filter(({ id }) => (activeDestination === null ? folders.has(id) : id === activeDestination))
    .flatMap(({ id, name }): LibraryRow[] => {
      const items = folders.get(id) ?? [];
      const key = `root:${id}`;
      const expanded = !toggled.has(key);
      const nested = items.some((torrent) => torrent.fileCount > 1);
      const root = {
        expanded,
        height: TREE_ROW_HEIGHT,
        id,
        items,
        key,
        kind: "root",
        name,
      } as const;
      if (!expanded) {
        return [root];
      }
      return [
        root,
        ...items.flatMap((torrent): LibraryRow[] => {
          const node = { ...torrentRow(torrent, TREE_ROW_HEIGHT), nested };
          if (torrent.fileCount <= 1) {
            return [node];
          }
          const open = toggled.has(torrent.id);
          return open
            ? [
                { ...node, expanded: open },
                {
                  height: torrent.fileCount * FILE_HEIGHT,
                  key: `files:${torrent.id}`,
                  kind: "files",
                  torrent,
                },
              ]
            : [{ ...node, expanded: open }];
        }),
      ];
    });
  return (
    <LibraryGrid model={model} rows={rows} toggle={toggle}>
      {(row, context) => {
        if (row.kind === "heading") {
          return null;
        }
        if (row.kind === "files") {
          return (
            <div
              className="absolute inset-x-0 text-[13px]"
              key={row.key}
              style={context.props.style}
            >
              <TorrentFiles firstLine={context.props["aria-rowindex"]} id={row.torrent.id} />
            </div>
          );
        }
        if (row.kind === "root") {
          const path = host?.destinations.find((item) => item.id === row.id)?.downloadPath;
          const RootIcon = row.expanded ? FolderOpenIcon : FolderIcon;
          return (
            <div
              key={row.key}
              {...context.props}
              className={cn(
                ROW,
                "h-9 gap-1.5 rounded-[10px] pr-2 pl-1 text-[13px]",
                manage && REVEAL,
              )}
            >
              <GridPart className="flex shrink-0 items-center gap-1.5" role="gridcell">
                <Button
                  aria-label={`${row.expanded ? "Collapse" : "Expand"} ${row.name}`}
                  className={DISCLOSURE}
                  onClick={() => toggle(row.key)}
                  size="icon-xs"
                  tabIndex={-1}
                  variant="ghost"
                >
                  <ChevronRightIcon
                    className={cn(
                      "size-3.5 transition-transform duration-200",
                      row.expanded && "rotate-90",
                    )}
                  />
                </Button>
                <SelectCell
                  className="size-4"
                  context={context}
                  ids={row.items.map((item) => item.id)}
                  label={`Select every torrent in ${row.name}`}
                  model={model}
                >
                  <RootIcon className="text-muted-foreground size-4" />
                </SelectCell>
              </GridPart>
              <GridPart className="flex min-w-0 flex-1 items-center gap-1.5" role="gridcell">
                <span className="shrink-0 font-semibold">{row.name}</span>
                <span
                  className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-[11px]"
                  title={path}
                >
                  {path}
                </span>
              </GridPart>
              <GridPart
                className="text-muted-foreground shrink-0 font-mono text-[11.5px] tabular-nums"
                role="gridcell"
              >
                {bytes(row.items.reduce((sum, item) => sum + selectedSize(item), 0))}
              </GridPart>
            </div>
          );
        }
        const { expanded, torrent } = row;
        const [title, release] = splitRelease(torrent.name);
        const TorrentIcon =
          torrent.fileCount <= 1
            ? videoFile.test(torrent.name)
              ? FilePlayIcon
              : FileIcon
            : expanded
              ? FolderOpenIcon
              : FolderIcon;
        return (
          <div
            key={row.key}
            {...context.props}
            className={cn(
              ROW,
              "h-9 gap-1.5 rounded-[10px] pr-1.5 pl-1 text-[13px]",
              manage && REVEAL,
              selectedId === torrent.id && cn(OPENED, "after:inset-y-2"),
            )}
            data-status={torrent.status}
          >
            <GridPart className="flex shrink-0 items-center gap-1.5 self-stretch" role="gridcell">
              <span aria-hidden="true" className={indentGuide} />
              {expanded === undefined ? (
                <span aria-hidden="true" className={cn("shrink-0", row.nested ? "w-5" : "w-2.5")} />
              ) : (
                <Button
                  aria-label={`${expanded ? "Hide" : "Show"} files of ${torrent.name}`}
                  className={DISCLOSURE}
                  onClick={() => toggle(row.key)}
                  size="icon-xs"
                  tabIndex={-1}
                  variant="ghost"
                >
                  <ChevronRightIcon
                    className={cn(
                      "size-3.5 transition-transform duration-200",
                      expanded && "rotate-90",
                    )}
                  />
                </Button>
              )}
              <SelectCell
                className="size-4"
                context={context}
                ids={[torrent.id]}
                label={`Select ${torrent.name}`}
                model={model}
              >
                <TorrentIcon className="text-muted-foreground size-4" />
              </SelectCell>
            </GridPart>
            <GridPart className="min-w-0 flex-1" role="gridcell">
              <button
                className={cn(
                  "text-foreground w-full min-w-0 border-0 bg-transparent p-0 text-left",
                  STRETCHED,
                )}
                onClick={(event) => context.press(event, torrent)}
                tabIndex={-1}
                type="button"
              >
                <TruncatedText className="relative block truncate font-medium" text={torrent.name}>
                  {title}
                  <span className="text-muted-foreground font-normal">{release}</span>
                </TruncatedText>
              </button>
            </GridPart>
            <GridPart className="flex shrink-0 items-center gap-1.5" role="gridcell">
              <VerificationState torrent={torrent} />
              <StatusGlyph
                progress={torrent.progress}
                size={20}
                status={torrent.status}
                title={torrent.waitingToSeed ? waitingToSeedReason : undefined}
              />
              <span className="text-muted-foreground w-[76px] shrink-0 text-right font-mono text-[11.5px] whitespace-nowrap tabular-nums @max-[420px]/library:hidden">
                {bytes(selectedSize(torrent))}
              </span>
            </GridPart>
            <TorrentActions
              className="w-[88px]"
              model={model}
              tabIndex={context.controlTabIndex}
              torrent={torrent}
            >
              {torrent.status === "seeding" && torrent.uploadSpeed ? (
                <b className="text-(--outbound)">↑ {speed(torrent.uploadSpeed)}</b>
              ) : torrent.status !== "seeding" && torrent.downloadSpeed ? (
                <b className="text-(--inbound)">↓ {speed(torrent.downloadSpeed)}</b>
              ) : null}
            </TorrentActions>
          </div>
        );
      }}
    </LibraryGrid>
  );
}

/** Files of one expanded torrent, read only while its node stays open. */
function TorrentFiles({ firstLine, id }: { firstLine: number; id: string }) {
  const { data, error } = useQuery(api.torrents({ id }).get.live());
  if (error || !data) {
    return (
      <GridPart
        aria-level={3}
        aria-rowindex={firstLine}
        className="text-muted-foreground flex h-7 items-center pl-[68px] text-[12px]"
        role="row"
      >
        <GridPart role="gridcell">{error ? "Files are unavailable." : "Loading files…"}</GridPart>
      </GridPart>
    );
  }
  return data.files.map((file, index) => (
    <GridPart
      aria-level={3}
      aria-rowindex={firstLine + index}
      className="flex h-7 items-center gap-1.5 pr-1.5 text-[12.5px] text-(--text-secondary)"
      key={file.index}
      role="row"
    >
      <span aria-hidden="true" className={indentGuide} />
      <span aria-hidden="true" className={indentGuide} />
      <span aria-hidden="true" className="w-2.5 shrink-0" />
      {videoFile.test(file.name) ? (
        <FilePlayIcon className="text-muted-foreground size-4 shrink-0" />
      ) : (
        <FileIcon className="text-muted-foreground size-4 shrink-0" />
      )}
      <GridPart className="min-w-0 flex-1" role="gridcell">
        <TruncatedText className="block truncate" text={file.name} />
      </GridPart>
      <GridPart
        className="text-muted-foreground w-10 shrink-0 text-right text-[11.5px] tabular-nums"
        role="gridcell"
      >
        {percent(file.progress)}
      </GridPart>
      <GridPart
        className="text-muted-foreground w-[76px] shrink-0 text-right font-mono text-[11.5px] whitespace-nowrap tabular-nums @max-[420px]/library:hidden"
        role="gridcell"
      >
        {bytes(file.length)}
      </GridPart>
      <span aria-hidden="true" className="w-[88px] shrink-0" />
    </GridPart>
  ));
}
