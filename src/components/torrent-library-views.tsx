import { useQuery } from "@teyik0/furin/client";
import { cn } from "cn";
import {
  ArrowUpDownIcon,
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
import { useCallback, useState } from "react";

import type { useTorrentLibrary } from "../hooks/use-torrent-library";
import { filters, statusFilters } from "../hooks/use-torrent-library";
import { api } from "../lib/client";
import { showTorrent } from "../lib/navigation";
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
import { TorrentLibraryMenu, TorrentLibraryMenuTrigger } from "./torrent-menu";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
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

const sorts = [
  { label: "Newest first", value: "added" },
  { label: "Name", value: "name" },
  { label: "Progress", value: "progress" },
  { label: "Queue order", value: "queue" },
] as const;
const bulkActions = [
  ["pause", "pause", "Pause"],
  ["resume", "play", "Resume"],
] as const;

const SEGMENTS = "gap-0.5 rounded-xl border border-(--line) bg-(--soft) p-[3px]";
const SEGMENT =
  "text-(--text-secondary) hover:text-foreground aria-pressed:text-foreground h-[26px] min-w-0 gap-1.5 rounded-[8px] px-2.5 text-[12px] font-medium hover:bg-transparent aria-pressed:bg-(--panel) aria-pressed:shadow-[0_1px_2px_#0000001f,inset_0_0_0_1px_var(--line)]";

export function TorrentLibraryToolbar({ model }: { model: ReturnType<typeof useTorrentLibrary> }) {
  const {
    bulk,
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
    act,
  } = model;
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
      <InputGroup className="ml-auto h-8 w-[230px] min-w-[140px] flex-[0_1_230px] rounded-[10px] border-(--line) bg-(--panel) @max-[1100px]/main:ml-0 @max-[1100px]/main:flex-1 dark:bg-(--panel) [&_input::-webkit-search-cancel-button]:hidden">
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
          "flex shrink-0 items-center gap-1.5 @max-[1100px]/main:order-last @max-[1100px]/main:grid @max-[1100px]/main:w-full @max-[1100px]/main:grid-cols-4 @max-[1100px]/main:*:data-[slot=select-trigger]:w-full @max-[1100px]/main:*:data-[slot=select-trigger]:min-w-0 @max-[480px]/main:grid-cols-2",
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
          className="w-auto shrink-0"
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
          items={sorts}
          onValueChange={(value) => {
            if (value !== null) {
              setSort(value);
            }
          }}
          value={sort}
        >
          <SelectTrigger aria-label="Sort torrents" className="shrink-0">
            <ArrowUpDownIcon className="size-3.5" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false}>
            <SelectGroup>
              {sorts.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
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
      <span className="flex shrink-0 items-center gap-0.5">
        {bulkActions.map(([action, icon, label]) => (
          <ActionTooltip key={action}>
            <Button
              aria-label={`${label} all`}
              className="text-muted-foreground hover:text-foreground size-8 rounded-[10px]"
              disabled={pending.has("bulk") || !torrents.length}
              onClick={() =>
                void act("bulk", () =>
                  bulk.mutateAsync({ action, ids: torrents.map((torrent) => torrent.id) }),
                )
              }
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <Icon name={icon} size={15} />
            </Button>
          </ActionTooltip>
        ))}
      </span>
    </div>
  );
}

// Rows are grouped by what they are doing; the chosen sort applies inside each group.
const GROUPS = ["Active", "Seeding", "Idle"] as const;
const groupOf = (torrent: ReturnType<typeof useTorrentLibrary>["torrents"][number]) =>
  torrent.status === "seeding"
    ? "Seeding"
    : torrent.status === "paused" || (torrent.status === "idle" && torrent.progress === 1)
      ? "Idle"
      : "Active";
const SEPARATOR = (
  <span aria-hidden="true" className="size-[3px] shrink-0 rounded-full bg-current opacity-50" />
);

export function TorrentLibraryList({ model }: { model: ReturnType<typeof useTorrentLibrary> }) {
  const { router, activeDestination, destinations, torrents, selectedId, serverId } = model;
  // Re-created per selection so the newly selected row scrolls into view once, not on every update.
  const followSelection = useCallback(
    (row: HTMLElement | null) => {
      if (row?.dataset.id === selectedId) {
        row.scrollIntoView({ block: "nearest" });
      }
    },
    [selectedId],
  );
  if (!torrents.length) {
    return <LibraryEmpty model={model} />;
  }
  return (
    // One flat keyed list: a torrent changing group moves instead of remounting.
    <TorrentLibraryMenu model={model}>
      <ul
        aria-label="Torrents"
        className="m-0 flex min-h-0 flex-1 [scrollbar-width:thin] list-none flex-col gap-px overflow-auto px-3 pt-1 pb-6"
      >
        {/* Queue order is one sequence across states, so it is never split into groups. */}
        {(model.sort === "queue"
          ? [{ items: torrents, name: null }]
          : GROUPS.map((name) => ({
              items: torrents.filter((torrent) => groupOf(torrent) === name),
              name,
            }))
        ).flatMap(({ items, name }) => [
          name && items.length ? (
            <li key={`group:${name}`}>
              <h2 className="text-muted-foreground flex items-center gap-2 px-2 pt-3.5 pb-1.5 text-[11px] font-semibold tracking-[0.06em] uppercase">
                {name}
                <span className="font-mono font-normal tabular-nums">{items.length}</span>
                <span aria-hidden="true" className="h-px flex-1 bg-(--line)" />
              </h2>
            </li>
          ) : null,
          ...items.map((torrent) => {
            const destination = destinations.find((item) => item.id === torrent.destinationId);
            const selected = selectedId === torrent.id;
            const marker = RELEASE_MARKER.exec(torrent.name);
            const split = marker && marker.index > 0 ? marker.index : torrent.name.length;
            const downloading = torrent.status === "downloading";
            return (
              <li
                className={cn(
                  "group/row relative isolate flex items-center rounded-xl transition-[background-color,box-shadow] duration-150 ease-[ease] [--reveal:0] hover:bg-(--surface-hover) hover:[--reveal:1] has-focus-visible:[--reveal:1] has-data-popup-open:[--reveal:1]",
                  selected &&
                    "bg-(--panel) shadow-(--raised-shadow) after:absolute after:inset-y-3.5 after:-left-1.5 after:w-[3px] after:rounded-[3px] after:bg-(--status)",
                )}
                data-id={torrent.id}
                data-status={torrent.status}
                key={torrent.id}
                ref={followSelection}
                style={{ "--progress": `${(torrent.progress ?? 0) * 100}%` } as CSSProperties}
              >
                {downloading || torrent.status === "checking" ? (
                  <span
                    aria-hidden="true"
                    className="progress-wash absolute inset-0 -z-1 rounded-[inherit]"
                  />
                ) : null}
                <button
                  aria-current={selected}
                  className="text-foreground grid min-w-0 flex-1 grid-cols-[36px_minmax(0,1fr)_150px] items-center gap-3.5 border-0 bg-transparent py-2.5 pl-2.5 text-left @max-[560px]/library:grid-cols-[32px_minmax(0,1fr)] @max-[560px]/library:gap-2.5"
                  onClick={() => void showTorrent(router, serverId, activeDestination, torrent.id)}
                  type="button"
                >
                  <StatusGlyph progress={torrent.progress} size={36} status={torrent.status} />
                  <span className="min-w-0">
                    <span className="block truncate text-[13.5px] font-semibold tracking-[-0.01em]">
                      {torrent.name.slice(0, split)}
                      <span className="text-muted-foreground font-normal">
                        {torrent.name.slice(split)}
                      </span>
                    </span>
                    <span className="text-muted-foreground mt-[3px] flex min-w-0 items-center gap-2 overflow-hidden text-[11.5px] whitespace-nowrap">
                      <span
                        className="max-w-[45%] shrink-0 truncate font-semibold text-(--status)"
                        title={torrent.waitingToSeed ? waitingToSeedReason : undefined}
                      >
                        {torrentStatusLabel(torrent)}
                      </span>
                      {activeDestination === null ? (
                        <>
                          {SEPARATOR}
                          <span className="max-w-[35%] shrink-0 truncate" title={destination?.name}>
                            {destination?.name ?? "—"}
                          </span>
                        </>
                      ) : null}
                      {SEPARATOR}
                      <span className="min-w-0 truncate font-mono tabular-nums">
                        {torrent.downloaded === null || torrent.progress === 1
                          ? bytes(torrent.length)
                          : `${bytes(torrent.downloaded)} of ${bytes(torrent.length)}`}
                      </span>
                      {torrent.tags.length ? (
                        <span className="flex min-w-0 gap-1 overflow-hidden">
                          {torrent.tags.map((tag) => (
                            <span
                              className="shrink-0 rounded-[5px] border border-(--line) bg-(--soft) px-1.5 text-[10.5px] text-(--text-secondary)"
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
                <TorrentActions
                  className="w-[124px] pr-3 pl-1.5 @max-[420px]/library:w-[108px]"
                  model={model}
                  torrent={torrent}
                >
                  {torrent.storageIssue ? (
                    <>
                      <b className="text-destructive font-semibold">Repair</b>
                      <small className="max-w-full truncate">{torrentStatusLabel(torrent)}</small>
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
                      <small>{torrent.eta === null ? "—" : `${duration(torrent.eta)} left`}</small>
                    </>
                  )}
                </TorrentActions>
              </li>
            );
          }),
        ])}
      </ul>
    </TorrentLibraryMenu>
  );
}

function LibraryEmpty({ model }: { model: ReturnType<typeof useTorrentLibrary> }) {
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
  torrent,
}: {
  children: ReactNode;
  className: string;
  model: ReturnType<typeof useTorrentLibrary>;
  torrent: ReturnType<typeof useTorrentLibrary>["torrents"][number];
}) {
  const { act, pause, pending, repair, resume, setModal } = model;
  const stopped = torrent.status === "paused" || torrent.status === "error";
  return (
    <span
      className={cn("grid shrink-0 items-center justify-items-end *:[grid-area:1/1]", className)}
    >
      <span className="[&_small]:text-muted-foreground pointer-events-none flex max-w-full flex-col items-end text-right text-[12px] whitespace-nowrap tabular-nums transition-[opacity,translate] duration-150 ease-[ease] not-pointer-coarse:translate-x-[calc(var(--reveal)*-6px)] not-pointer-coarse:opacity-[calc(1-var(--reveal))] [&_b]:font-mono [&_b]:font-medium [&_small]:font-mono [&_small]:text-[11px]">
        {children}
      </span>
      <span className="flex gap-0.5 transition-[opacity,translate] duration-150 ease-[ease] not-pointer-coarse:translate-x-[calc((1-var(--reveal))*6px)] not-pointer-coarse:opacity-(--reveal) pointer-coarse:hidden">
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
            onClick={() => setModal({ torrent, type: "remove" })}
            size="icon-sm"
            type="button"
            variant="ghost"
          >
            <Icon name="trash" size={15} />
          </Button>
        </ActionTooltip>
        <TorrentLibraryMenuTrigger torrent={torrent} />
      </span>
    </span>
  );
}

const videoFile = /\.(?:avi|m2ts|m4v|mkv|mov|mp4|mpe?g|ts|webm|wmv)$/iu;
const indentGuide =
  "relative w-5 shrink-0 self-stretch before:absolute before:inset-y-0 before:left-[9.5px] before:border-(--line) before:border-l";
// Checkbox and icon share one cell: the checkbox replaces the icon on hover or while selecting.
const checkboxCell = "grid size-4 shrink-0 *:[grid-area:1/1]";
const coveredIcon =
  "pointer-events-none size-4 transition-opacity opacity-[calc(1-var(--reveal))] pointer-coarse:opacity-0";
const hiddenCheckbox =
  "transition-opacity not-pointer-coarse:not-data-checked:not-data-indeterminate:opacity-(--reveal)";

/** The thread folders as tree roots, their torrents as nodes, and each torrent's files on demand. */
export function TorrentLibraryTree({ model }: { model: ReturnType<typeof useTorrentLibrary> }) {
  const {
    act,
    activeDestination,
    bulk,
    destinations,
    host,
    pending,
    router,
    selectedId,
    serverId,
    torrents,
  } = model;
  // Thread folders start expanded and torrents collapsed; the set holds nodes flipped from that.
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  // Torrents removed or filtered out leave the selection on their own.
  const checked = torrents.filter((torrent) => picked.has(torrent.id)).map((torrent) => torrent.id);
  const toggle = (id: string) =>
    setToggled((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  const pick = (ids: string[], on: boolean) =>
    setPicked((previous) => {
      const next = new Set(previous);
      for (const id of ids) {
        if (on) {
          next.add(id);
        } else {
          next.delete(id);
        }
      }
      return next;
    });
  // Re-created per selection so the newly selected row scrolls into view once, not on every update.
  const followSelection = useCallback(
    (row: HTMLElement | null) => {
      if (row?.dataset.id === selectedId) {
        row.scrollIntoView({ block: "nearest" });
      }
    },
    [selectedId],
  );
  const iconClass = checked.length > 0 ? "invisible size-4" : coveredIcon;
  const roots = destinations.filter((destination) =>
    activeDestination === null
      ? torrents.some((torrent) => torrent.destinationId === destination.id)
      : destination.id === activeDestination,
  );
  if (!torrents.length) {
    return <LibraryEmpty model={model} />;
  }
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <TorrentLibraryMenu model={model}>
        <ul
          aria-label="Torrents"
          className={cn(
            "m-0 min-h-0 flex-1 [scrollbar-width:thin] list-none overflow-auto px-3 pt-2 pb-6 text-[13px]",
            checked.length > 0 && "pb-16",
          )}
        >
          {roots.map((root) => {
            const open = !toggled.has(root.id);
            const items = torrents.filter((torrent) => torrent.destinationId === root.id);
            const folders = items.some((torrent) => torrent.fileCount > 1);
            const count = items.filter((torrent) => picked.has(torrent.id)).length;
            const path = host?.destinations.find((item) => item.id === root.id)?.downloadPath;
            const RootIcon = open ? FolderOpenIcon : FolderIcon;
            return (
              <li key={root.id}>
                <div className="group/row flex h-9 items-center gap-1.5 rounded-[10px] pr-2 pl-1 transition-colors duration-150 [--reveal:0] hover:bg-(--surface-hover) hover:[--reveal:1] has-focus-visible:[--reveal:1]">
                  <Button
                    aria-expanded={open}
                    aria-label={`${open ? "Collapse" : "Expand"} ${root.name}`}
                    className="text-muted-foreground aria-expanded:[&:not(:hover)]:text-muted-foreground size-5 aria-expanded:[&:not(:hover)]:bg-transparent"
                    onClick={() => toggle(root.id)}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <ChevronRightIcon
                      className={cn(
                        "size-3.5 transition-transform duration-200",
                        open && "rotate-90",
                      )}
                    />
                  </Button>
                  <span className={checkboxCell}>
                    <Checkbox
                      aria-label={`Select every torrent in ${root.name}`}
                      checked={count > 0 && count === items.length}
                      className={cn("after:-inset-x-1", checked.length === 0 && hiddenCheckbox)}
                      indeterminate={count > 0 && count < items.length}
                      onCheckedChange={(on) =>
                        pick(
                          items.map((torrent) => torrent.id),
                          on,
                        )
                      }
                    />
                    <RootIcon className={cn("text-muted-foreground", iconClass)} />
                  </span>
                  <span className="shrink-0 font-semibold">{root.name}</span>
                  <span
                    className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-[11px]"
                    title={path}
                  >
                    {path}
                  </span>
                  <span className="text-muted-foreground shrink-0 font-mono text-[11.5px] tabular-nums">
                    {bytes(items.reduce((total, torrent) => total + torrent.length, 0))}
                  </span>
                </div>
                {open && (
                  <ul className="m-0 list-none p-0">
                    {items.map((torrent) => {
                      const expanded = toggled.has(torrent.id);
                      const marker = RELEASE_MARKER.exec(torrent.name);
                      const split = marker && marker.index > 0 ? marker.index : torrent.name.length;
                      const selected = selectedId === torrent.id;
                      const TorrentIcon =
                        torrent.fileCount <= 1
                          ? videoFile.test(torrent.name)
                            ? FilePlayIcon
                            : FileIcon
                          : expanded
                            ? FolderOpenIcon
                            : FolderIcon;
                      return (
                        <li data-status={torrent.status} key={torrent.id}>
                          <div
                            className={cn(
                              "group/row relative flex h-9 items-center gap-1.5 rounded-[10px] pr-1.5 pl-1 transition-[background-color,box-shadow] duration-150 [--reveal:0] hover:bg-(--surface-hover) hover:[--reveal:1] has-focus-visible:[--reveal:1] has-data-popup-open:[--reveal:1]",
                              selected &&
                                "bg-(--panel) shadow-(--raised-shadow) after:absolute after:inset-y-2 after:-left-1.5 after:w-[3px] after:rounded-[3px] after:bg-(--status)",
                            )}
                            data-id={torrent.id}
                            ref={followSelection}
                          >
                            <span aria-hidden="true" className={indentGuide} />
                            {torrent.fileCount <= 1 ? (
                              <span
                                aria-hidden="true"
                                className={cn("shrink-0", folders ? "w-5" : "w-2.5")}
                              />
                            ) : (
                              <Button
                                aria-expanded={expanded}
                                aria-label={`${expanded ? "Hide" : "Show"} files of ${torrent.name}`}
                                className="text-muted-foreground aria-expanded:[&:not(:hover)]:text-muted-foreground size-5 aria-expanded:[&:not(:hover)]:bg-transparent"
                                onClick={() => toggle(torrent.id)}
                                size="icon-xs"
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
                            <span className={checkboxCell}>
                              <Checkbox
                                aria-label={`Select ${torrent.name}`}
                                checked={picked.has(torrent.id)}
                                className={cn(
                                  "after:-inset-x-1",
                                  checked.length === 0 && hiddenCheckbox,
                                )}
                                onCheckedChange={(on) => pick([torrent.id], on)}
                              />
                              <TorrentIcon className={cn("text-muted-foreground", iconClass)} />
                            </span>
                            <button
                              aria-current={selected}
                              className="text-foreground min-w-0 flex-1 truncate border-0 bg-transparent p-0 text-left"
                              onClick={() =>
                                void showTorrent(router, serverId, activeDestination, torrent.id)
                              }
                              type="button"
                            >
                              <span className="block truncate font-medium">
                                {torrent.name.slice(0, split)}
                                <span className="text-muted-foreground font-normal">
                                  {torrent.name.slice(split)}
                                </span>
                              </span>
                            </button>
                            <StatusGlyph
                              progress={torrent.progress}
                              size={20}
                              status={torrent.status}
                              title={torrent.waitingToSeed ? waitingToSeedReason : undefined}
                            />
                            <span className="text-muted-foreground w-[76px] shrink-0 text-right font-mono text-[11.5px] whitespace-nowrap tabular-nums @max-[420px]/library:hidden">
                              {bytes(torrent.length)}
                            </span>
                            <TorrentActions className="w-[88px]" model={model} torrent={torrent}>
                              {torrent.status === "seeding" && torrent.uploadSpeed ? (
                                <b className="text-(--outbound)">↑ {speed(torrent.uploadSpeed)}</b>
                              ) : torrent.status !== "seeding" && torrent.downloadSpeed ? (
                                <b className="text-(--inbound)">↓ {speed(torrent.downloadSpeed)}</b>
                              ) : null}
                            </TorrentActions>
                          </div>
                          {expanded && (
                            <ul className="m-0 list-none p-0">
                              <TorrentFiles id={torrent.id} />
                            </ul>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      </TorrentLibraryMenu>
      {checked.length > 0 && (
        <div
          aria-label="Selected torrents"
          className="fade-in slide-in-from-bottom-2 animate-in absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-xl border border-(--line) bg-(--panel)/90 p-1 pl-3 text-[12.5px] whitespace-nowrap shadow-(--raised-shadow) backdrop-blur-md"
          role="toolbar"
        >
          <span className="mr-1.5 font-semibold tabular-nums">{checked.length} selected</span>
          {bulkActions.map(([action, icon, label]) => (
            <Button
              disabled={pending.has("bulk")}
              key={action}
              onClick={() => void act("bulk", () => bulk.mutateAsync({ action, ids: checked }))}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Icon name={icon} size={14} />
              {label}
            </Button>
          ))}
          <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-(--line)" />
          <ActionTooltip>
            <Button
              aria-label="Clear selection"
              onClick={() => setPicked(new Set())}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <XIcon />
            </Button>
          </ActionTooltip>
        </div>
      )}
    </div>
  );
}

/** Files of one expanded torrent, read only while its node stays open. */
function TorrentFiles({ id }: { id: string }) {
  const { data, error } = useQuery(api.torrents({ id }).get.live());
  if (error || !data) {
    return (
      <li className="text-muted-foreground flex h-7 items-center pl-[68px] text-[12px]">
        {error ? "Files are unavailable." : "Loading files…"}
      </li>
    );
  }
  return data.files.map((file) => (
    <li
      className="flex h-7 items-center gap-1.5 pr-1.5 text-[12.5px] text-(--text-secondary)"
      key={file.index}
    >
      <span aria-hidden="true" className={indentGuide} />
      <span aria-hidden="true" className={indentGuide} />
      <span aria-hidden="true" className="w-2.5 shrink-0" />
      {videoFile.test(file.name) ? (
        <FilePlayIcon className="text-muted-foreground size-4 shrink-0" />
      ) : (
        <FileIcon className="text-muted-foreground size-4 shrink-0" />
      )}
      <span className="min-w-0 flex-1 truncate" title={file.name}>
        {file.name}
      </span>
      <span className="text-muted-foreground w-10 shrink-0 text-right text-[11.5px] tabular-nums">
        {percent(file.progress)}
      </span>
      <span className="text-muted-foreground w-[76px] shrink-0 text-right font-mono text-[11.5px] whitespace-nowrap tabular-nums @max-[420px]/library:hidden">
        {bytes(file.length)}
      </span>
      <span aria-hidden="true" className="w-[88px] shrink-0" />
    </li>
  ));
}
