import { cn } from "cn";
import { useAtomValue } from "jotai";
import { XIcon } from "lucide-react";
import type { ComponentProps, CSSProperties, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { useCallback, useEffectEvent, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import { useMountedLoad } from "../hooks/use-mounted-load";
import type { useTorrentLibrary } from "../hooks/use-torrent-library";
import { useVirtualRows } from "../hooks/use-virtual-rows";
import { torrentCount } from "../lib/bulk-report";
import { showTorrent } from "../lib/navigation";
import { modalAtom } from "../state/workspace";
import { ActionTooltip } from "./action-tooltip";
import { Icon } from "./icon";
import { SelectionMenuItems, TorrentLibraryMenu } from "./torrent-menu";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./ui/dropdown-menu";

export type LibraryModel = ReturnType<typeof useTorrentLibrary>;

export type LibraryRow = { height: number; key: string } & (
  | { count: number; kind: "heading"; name: string }
  | {
      expanded: boolean;
      id: string;
      items: LibraryTorrent[];
      kind: "root";
      name: string;
    }
  | { expanded?: boolean; kind: "torrent"; nested?: boolean; torrent: LibraryTorrent }
  | { kind: "files"; torrent: LibraryTorrent }
);

const PAGE = 10;
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const OPEN_POPUP =
  '[role="dialog"][data-open], [role="alertdialog"][data-open], [role="menu"][data-open], [role="listbox"][data-open]';
const TREE_LEVELS = { files: 3, heading: undefined, root: 1, torrent: 2 };

const rowTorrents = (row: LibraryRow) => {
  if (row.kind === "torrent") {
    return [row.torrent.id];
  }
  return row.kind === "root" ? row.items.map((torrent) => torrent.id) : [];
};
const focusable = (row: LibraryRow) => row.kind === "torrent" || row.kind === "root";
const linesOf = (row: LibraryRow) => (row.kind === "files" ? row.torrent.fileCount : 1);

interface RowContext {
  check: (ids: string[], on: boolean, event: Event) => void;
  controlTabIndex: 0 | -1;
  picked: boolean;
  press: (event: MouseEvent<HTMLButtonElement>, torrent: LibraryTorrent) => void;
  props: {
    "aria-current"?: true;
    "aria-expanded"?: boolean;
    "aria-level"?: number;
    "aria-rowindex": number;
    "aria-selected"?: boolean;
    "data-id"?: string;
    "data-row": string;
    onFocus?: () => void;
    role: "row";
    style: CSSProperties;
    tabIndex?: 0 | -1;
  };
}

export function LibraryGrid({
  children,
  model,
  rows,
  toggle,
}: {
  children: (row: LibraryRow, context: RowContext) => ReactNode;
  model: LibraryModel;
  rows: LibraryRow[];
  toggle?: (key: string) => void;
}) {
  const { clearSelection, manage, pick, picked, replaceSelection, selectedId, selection } = model;
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [anchor, setAnchor] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const holdsFocus = useRef<boolean>(false);
  const lastFocusedIndex = useRef<number>(0);
  const modalOpen = useAtomValue(modalAtom) !== null;
  const { observe, offsets, reveal, total, visible } = useVirtualRows(
    rows.map((row) => row.height),
  );
  const indexOf = (key: string | null) =>
    key === null ? -1 : rows.findIndex((row) => row.key === key);
  const selectedIndex = indexOf(selectedId);
  const focusedIndex = indexOf(focusedKey);
  const activeIndex = [focusedIndex, selectedIndex, rows.findIndex(focusable)].find(
    (index) => index !== -1,
  );
  const rendered =
    activeIndex === undefined || visible.includes(activeIndex)
      ? visible
      : [...visible, activeIndex].toSorted((a, b) => a - b);
  let lines = 0;
  const firstLines = rows.map((row) => {
    const first = lines + 1;
    lines += linesOf(row);
    return first;
  });

  const attachScroller = useCallback(
    (node: HTMLDivElement | null) => {
      scroller.current = node;
      return observe(node);
    },
    [observe],
  );
  const followSelection = useMountedLoad<HTMLDivElement>(
    [selectedId, selectedIndex === -1],
    (_signal, node) => {
      if (selectedIndex !== -1 && node.parentElement) {
        reveal(node.parentElement, selectedIndex);
      }
    },
  );

  const focusInPlace = (row: LibraryRow | undefined) => {
    if (row) {
      flushSync(() => setFocusedKey(row.key));
      scroller.current
        ?.querySelector<HTMLElement>(`[data-row="${CSS.escape(row.key)}"]`)
        ?.focus({ preventScroll: true });
    }
  };
  const focusRow = (index: number) => {
    if (rows[index] && scroller.current) {
      reveal(scroller.current, rows.findIndex(focusable) === index ? 0 : index);
      focusInPlace(rows[index]);
    }
  };
  const recoverFocus = useMountedLoad<HTMLDivElement>(
    [focusedIndex, selection.length === 0, modalOpen],
    (signal) => {
      if (focusedIndex !== -1) {
        lastFocusedIndex.current = focusedIndex;
      }
      requestAnimationFrame(() => {
        if (
          !(signal.aborted || modalOpen) &&
          holdsFocus.current &&
          document.activeElement === document.body
        ) {
          focusInPlace(
            rows.slice(lastFocusedIndex.current).find(focusable) ?? rows.findLast(focusable),
          );
        }
      });
    },
  );
  const extendTo = (id: string, keep: boolean, origin: string | null) => {
    const order = rows.flatMap((row) => (row.kind === "torrent" ? [row.torrent.id] : []));
    const from = [anchor, origin, id].find((item) => item !== null && order.includes(item));
    const ends = [order.indexOf(from ?? id), order.indexOf(id)].toSorted((a, b) => a - b);
    const range = order.slice(ends[0], (ends[1] ?? 0) + 1);
    setAnchor(from ?? id);
    if (keep) {
      pick(range, true);
    } else {
      replaceSelection(range);
    }
  };
  const open = (id: string) => {
    clearSelection();
    void showTorrent(model.router, model.serverId, model.activeDestination, id);
  };
  const press = (event: MouseEvent<HTMLButtonElement>, { id }: LibraryTorrent) => {
    const add = event.metaKey || event.ctrlKey;
    event.currentTarget
      .closest<HTMLElement>('[role="row"]')
      ?.focus({ focusVisible: false, preventScroll: true });
    if (manage && event.shiftKey) {
      extendTo(id, add, selectedId);
      return;
    }
    setAnchor(id);
    if (manage && add) {
      pick([id], !picked.has(id));
    } else {
      open(id);
    }
  };
  const check = (ids: string[], on: boolean, event: Event) => {
    const [id] = ids;
    if (id && ids.length === 1 && "shiftKey" in event && event.shiftKey === true) {
      extendTo(id, true, selectedId);
      return;
    }
    setAnchor(id ?? null);
    pick(ids, on);
  };

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const extend = manage && event.shiftKey;
    const stops = rows.flatMap((item, index) =>
      (extend ? item.kind === "torrent" : focusable(item)) ? [index] : [],
    );
    const current = activeIndex ?? -1;
    const before = stops.filter((index) => index < current);
    const after = stops.filter((index) => index > current);
    const targets = new Map([
      ["ArrowDown", after[0]],
      ["ArrowUp", before.at(-1)],
      ["End", after.at(-1)],
      ["Home", before[0]],
      ["PageDown", after[PAGE - 1] ?? after.at(-1)],
      ["PageUp", before.at(-PAGE) ?? before[0]],
    ]);
    if (!targets.has(event.key)) {
      return false;
    }
    event.preventDefault();
    const target = targets.get(event.key);
    const row = target === undefined ? undefined : rows[target];
    if (target !== undefined && row) {
      if (extend) {
        const origin = rows[current];
        extendTo(row.key, false, origin?.kind === "torrent" ? origin.key : null);
      } else {
        setAnchor(row.kind === "torrent" ? row.key : null);
      }
      focusRow(target);
    }
    return true;
  };
  const collapse = (event: KeyboardEvent<HTMLDivElement>, row: LibraryRow) => {
    if (!toggle || (event.key !== "ArrowRight" && event.key !== "ArrowLeft")) {
      return false;
    }
    event.preventDefault();
    const expanded = "expanded" in row ? row.expanded : undefined;
    if (expanded === (event.key === "ArrowLeft")) {
      toggle(row.key);
    } else if (event.key === "ArrowLeft" && row.kind === "torrent") {
      focusRow(
        rows.findLastIndex((item, index) => item.kind === "root" && index < rows.indexOf(row)),
      );
    }
    return true;
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const row = activeIndex === undefined ? undefined : rows[activeIndex];
    if (event.defaultPrevented || event.altKey || !row || move(event) || collapse(event, row)) {
      return;
    }
    if (!(event.target instanceof Element && event.target.getAttribute("role") === "row")) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (row.kind === "torrent") {
        setAnchor(row.key);
        open(row.key);
      } else {
        toggle?.(row.key);
      }
    } else if (event.key === " ") {
      event.preventDefault();
      const ids = rowTorrents(row);
      setAnchor(row.kind === "torrent" ? row.key : null);
      pick(ids, !ids.every((id) => picked.has(id)));
    }
  };

  const onShortcut = useEffectEvent((event: globalThis.KeyboardEvent) => {
    if (
      !manage ||
      (event.target instanceof Element && event.target.closest(EDITABLE)) ||
      document.querySelector(OPEN_POPUP)
    ) {
      return;
    }
    const all = event.key.toLowerCase() === "a" && (event.metaKey || event.ctrlKey);
    if (all && !(event.altKey || event.shiftKey)) {
      event.preventDefault();
      replaceSelection(model.torrents.map((torrent) => torrent.id));
    } else if (event.key === "Escape") {
      clearSelection();
    }
  });
  const listenForShortcuts = useCallback((node: HTMLDivElement | null) => {
    if (!node) {
      return;
    }
    const handle = (event: globalThis.KeyboardEvent) => onShortcut(event);
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  }, []);

  const focusTracking = {
    onBlur: () => {
      holdsFocus.current &&= modalOpen;
    },
    onFocus: () => {
      holdsFocus.current = true;
    },
  };
  const gridProps = {
    "aria-label": "Torrents",
    "aria-multiselectable": manage,
    "aria-rowcount": lines,
    onKeyDown,
    role: toggle ? "treegrid" : "grid",
  };

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      {...focusTracking}
      ref={listenForShortcuts}
    >
      <div hidden ref={recoverFocus} />
      <TorrentLibraryMenu model={model}>
        <div
          {...gridProps}
          className={cn(
            "min-h-0 flex-1 [scrollbar-width:thin] overflow-auto px-3 pt-1 pb-6",
            selection.length > 0 && "pb-16",
          )}
          ref={attachScroller}
        >
          <div className="relative" ref={followSelection} style={{ height: total }}>
            {rendered.map((index) => {
              const row = rows[index];
              if (!row) {
                return null;
              }
              const ids = rowTorrents(row);
              const rowPicked = ids.length > 0 && ids.every((id) => picked.has(id));
              const focusProps = focusable(row)
                ? {
                    onFocus: () => setFocusedKey(row.key),
                    tabIndex: index === activeIndex ? (0 as const) : (-1 as const),
                  }
                : {};
              return children(row, {
                check,
                controlTabIndex: index === activeIndex ? 0 : -1,
                picked: rowPicked,
                press,
                props: {
                  ...focusProps,
                  "aria-current": index === selectedIndex || undefined,
                  "aria-expanded": "expanded" in row ? row.expanded : undefined,
                  "aria-level": toggle ? TREE_LEVELS[row.kind] : undefined,
                  "aria-rowindex": firstLines[index] ?? 1,
                  "aria-selected": manage && focusable(row) ? rowPicked : undefined,
                  "data-id": row.kind === "torrent" ? row.torrent.id : undefined,
                  "data-row": row.key,
                  role: "row",
                  style: { top: offsets[index] },
                },
              });
            })}
          </div>
        </div>
      </TorrentLibraryMenu>
      <p className="sr-only" role="status">
        {selection.length > 0 ? `${torrentCount(selection.length)} selected` : ""}
      </p>
      {selection.length > 0 ? (
        <SelectionBar
          clear={() => {
            clearSelection();
            focusRow(activeIndex ?? -1);
          }}
          model={model}
        />
      ) : null}
    </div>
  );
}

const checkboxCell = "relative z-1 grid shrink-0 place-items-center *:[grid-area:1/1]";
const coveredIcon =
  "pointer-events-none transition-opacity opacity-[calc(1-var(--reveal))] pointer-coarse:opacity-100";
const hiddenCheckbox =
  "transition-opacity not-data-checked:not-data-indeterminate:opacity-(--reveal) pointer-coarse:not-data-checked:not-data-indeterminate:opacity-0";

export function SelectCell({
  children,
  className,
  context,
  ids,
  label,
  model,
}: {
  children: ReactNode;
  className: string;
  context: RowContext;
  ids: string[];
  label: string;
  model: LibraryModel;
}) {
  if (!model.manage) {
    return <span className={cn("grid shrink-0 place-items-center", className)}>{children}</span>;
  }
  const selecting = model.selection.length > 0;
  const count = ids.filter((id) => model.picked.has(id)).length;
  return (
    <span className={cn(checkboxCell, className)}>
      <Checkbox
        aria-label={label}
        checked={context.picked}
        className={cn("after:-inset-2.5", !selecting && hiddenCheckbox)}
        indeterminate={count > 0 && count < ids.length}
        onCheckedChange={(on, { event }) => context.check(ids, on, event)}
        tabIndex={-1}
      />
      <span className={selecting ? "invisible" : coveredIcon}>{children}</span>
    </span>
  );
}

export function GridPart(props: ComponentProps<"div"> & { role: "gridcell" | "row" }) {
  return <div {...props} />;
}

const barActions = [
  ["pause", "pause", "Pause"],
  ["resume", "play", "Resume"],
] as const;

const busyButton = "aria-disabled:pointer-events-none aria-disabled:opacity-50";

function SelectionBar({ clear, model }: { clear: () => void; model: LibraryModel }) {
  const { pending, runBulk, selection, setModal } = model;
  const busy = pending.has("bulk");
  const label = "@max-[460px]/library:sr-only";
  return (
    <div
      aria-label="Selected torrents"
      className="fade-in slide-in-from-bottom-2 animate-in absolute bottom-3 left-1/2 z-2 flex -translate-x-1/2 items-center gap-0.5 rounded-xl border border-(--line) bg-(--panel)/90 p-1 pl-3 text-[12.5px] whitespace-nowrap shadow-(--raised-shadow) backdrop-blur-md"
      role="toolbar"
    >
      <span className="mr-1.5 font-semibold tabular-nums">
        {selection.length.toLocaleString("en-US")} selected
      </span>
      {barActions.map(([action, icon, text]) => (
        <Button
          className={busyButton}
          disabled={busy}
          focusableWhenDisabled
          key={action}
          onClick={() => void runBulk({ action, ids: selection.map((torrent) => torrent.id) })}
          size="sm"
          type="button"
          variant="ghost"
        >
          <Icon name={icon} size={14} />
          <span className={label}>{text}</span>
        </Button>
      ))}
      <Button
        className={cn(
          busyButton,
          "hover:text-destructive focus-visible:text-destructive hover:bg-(--danger-soft) dark:hover:bg-(--danger-soft)",
        )}
        disabled={busy}
        focusableWhenDisabled
        onClick={() => setModal({ torrents: selection, type: "remove" })}
        size="sm"
        type="button"
        variant="ghost"
      >
        <Icon name="trash" size={14} />
        <span className={label}>Remove…</span>
      </Button>
      <DropdownMenu>
        <ActionTooltip>
          <DropdownMenuTrigger
            aria-label="More actions for the selection"
            render={<Button size="icon-sm" type="button" variant="ghost" />}
          >
            <Icon name="more" size={15} />
          </DropdownMenuTrigger>
        </ActionTooltip>
        <DropdownMenuContent align="end" className="w-56" side="top">
          <SelectionMenuItems model={model} />
        </DropdownMenuContent>
      </DropdownMenu>
      <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-(--line)" />
      <ActionTooltip>
        <Button
          aria-label="Clear selection"
          onClick={clear}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <XIcon />
        </Button>
      </ActionTooltip>
    </div>
  );
}
