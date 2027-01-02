import { Menu } from "@base-ui/react/menu";
import { useMutation } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import type { ReactElement, SyntheticEvent } from "react";
import { useState } from "react";

import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import { useBulkAction } from "../hooks/use-bulk-action";
import type { DetailActionsProps } from "../hooks/use-detail-actions";
import type { useTorrentLibrary } from "../hooks/use-torrent-library";
import { copyText } from "../lib/browser";
import { torrentCount } from "../lib/bulk-report";
import { api } from "../lib/client";
import { sessionAtom } from "../state/workspace";
import { ActionTooltip } from "./action-tooltip";
import { repairLabel } from "./format";
import { Icon } from "./icon";
import { useSeedingConfirmation } from "./seeding-confirmation";
import { Button } from "./ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "./ui/context-menu";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "./ui/dropdown-menu";

const QUEUE_POSITIONS = [
  ["top", "Move to top"],
  ["up", "Move up"],
  ["down", "Move down"],
  ["bottom", "Move to bottom"],
] as const;
const UNCATEGORIZED = "none";
const libraryMenu = Menu.createHandle<string>();

export function TorrentMenuItems({
  torrent,
  destinations,
  busy,
  act,
  open,
}: Pick<DetailActionsProps, "act" | "busy" | "open"> & {
  destinations: { id: string; name: string }[];
  torrent: LibraryTorrent;
}) {
  const capabilities = useAtomValue(sessionAtom)?.capabilities;
  const endpoint = api.torrents({ id: torrent.id });
  const pause = useMutation(endpoint.pause.post);
  const resume = useMutation(endpoint.resume.post);
  const repair = useMutation(endpoint.repair.post);
  const reveal = useMutation(endpoint.reveal.post);
  const runBulkAction = useBulkAction();
  const announce = useMutation(endpoint.announce.post);
  const queue = useMutation(endpoint.queue.post);
  const options = useMutation(endpoint.options.patch);
  const organize = useMutation(endpoint.organization.put);
  const { seedingImpact } = useSeedingConfirmation();
  const verify = async () => {
    const refused = await runBulkAction({ action: "verify", ids: [torrent.id] }, [torrent]);
    if (refused) {
      throw new Error(refused.failures[0]?.detail ?? refused.message);
    }
  };
  const stopped = torrent.status === "paused" || torrent.status === "error";
  const transfer = torrent.storageIssue ? repair : stopped ? resume : pause;
  const copyMagnet = async () => {
    const read = async () => {
      const { data, error } = await endpoint.host.get();
      if (error) {
        throw error;
      }
      return data.magnet;
    };
    if (!window.isSecureContext) {
      await copyText(await read());
      return;
    }
    const magnet = async () => new Blob([await read()], { type: "text/plain" });
    await navigator.clipboard.write([new ClipboardItem({ "text/plain": magnet() })]);
  };
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel className="truncate" title={torrent.name}>
          {torrent.name}
        </DropdownMenuLabel>
        <DropdownMenuItem
          disabled={busy || (torrent.storageIssue !== null && torrent.status === "checking")}
          onClick={() => void act(torrent.id, () => transfer.mutateAsync())}
        >
          <Icon name={stopped ? "play" : "pause"} />
          {torrent.storageIssue ? repairLabel(torrent.storageIssue) : stopped ? "Resume" : "Pause"}
        </DropdownMenuItem>
        {capabilities?.hostNative ? (
          <DropdownMenuItem onClick={() => void act(torrent.id, () => reveal.mutateAsync())}>
            <Icon name="folder" />
            Open folder
          </DropdownMenuItem>
        ) : null}
        {capabilities?.owner ? (
          <DropdownMenuItem
            disabled={busy || torrent.fileCount === 0}
            onClick={() => open({ path: torrent.name, torrent, type: "rename" })}
          >
            <Icon name="edit" />
            Rename…
          </DropdownMenuItem>
        ) : null}
        {capabilities?.administer ? (
          <DropdownMenuItem onClick={() => void act(torrent.id, copyMagnet)}>
            <Icon name="copy" />
            Copy magnet link
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <CategorySubmenu
          busy={busy}
          choose={(categoryId) =>
            void act(torrent.id, async () => {
              if (await seedingImpact({ categoryId, change: "move", ids: [torrent.id] })) {
                open({ categoryId, torrents: [torrent], type: "category" });
                return;
              }
              await organize.mutateAsync({
                autoManaged: torrent.autoManaged,
                categoryId,
                tags: torrent.tags,
              });
            })
          }
          destinations={destinations}
          selected={torrent.categoryId}
        />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={busy}>
            <Icon name="arrowUp" />
            Queue
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-auto">
            {QUEUE_POSITIONS.map(([position, label]) => (
              <DropdownMenuItem
                key={position}
                onClick={() => void act(torrent.id, () => queue.mutateAsync({ position }))}
              >
                {label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuCheckboxItem
          checked={torrent.forceStart}
          closeOnClick
          disabled={busy}
          onCheckedChange={(forceStart) =>
            void act(torrent.id, () => options.mutateAsync({ forceStart }))
          }
        >
          <Icon name="activity" />
          Force start
        </DropdownMenuCheckboxItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem
          disabled={busy || torrent.fileCount === 0}
          onClick={() => void act(torrent.id, verify)}
        >
          <Icon name="shield" />
          Verify files
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={busy || stopped}
          onClick={() => void act(torrent.id, () => announce.mutateAsync())}
        >
          <Icon name="refresh" />
          Reannounce to trackers
        </DropdownMenuItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem
          onClick={() => open({ torrents: [torrent], type: "remove" })}
          variant="destructive"
        >
          <Icon name="trash" />
          Remove torrent…
        </DropdownMenuItem>
      </DropdownMenuGroup>
    </>
  );
}

function CategorySubmenu({
  busy,
  choose,
  destinations,
  selected,
}: {
  busy: boolean;
  choose: (categoryId: string | null) => void;
  destinations: { id: string; name: string }[];
  selected: string | null;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger disabled={busy}>
        <Icon name="grid" />
        Category
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-w-60">
        <DropdownMenuRadioGroup
          onValueChange={(value: string) => choose(value === UNCATEGORIZED ? null : value)}
          value={selected ?? UNCATEGORIZED}
        >
          {[{ id: UNCATEGORIZED, name: "Uncategorized" }, ...destinations].map(({ id, name }) => (
            <DropdownMenuRadioItem closeOnClick key={id} value={id}>
              <span className="truncate">{name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

const SELECTION_TRANSFERS = [
  ["pause", "pause", "Pause"],
  ["resume", "play", "Resume"],
] as const;
const SELECTION_CHECKS = [
  ["verify", "shield", "Verify files"],
  ["announce", "refresh", "Reannounce to trackers"],
] as const;

export function SelectionMenuItems({
  model: { pending, runBulk, selection, setModal },
}: {
  model: ReturnType<typeof useTorrentLibrary>;
}) {
  const busy = pending.has("bulk");
  const ids = selection.map((torrent) => torrent.id);
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel>{torrentCount(selection.length)} selected</DropdownMenuLabel>
        {SELECTION_TRANSFERS.map(([action, icon, label]) => (
          <DropdownMenuItem
            disabled={busy}
            key={action}
            onClick={() => void runBulk({ action, ids })}
          >
            <Icon name={icon} />
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem
          disabled={busy}
          onClick={() => setModal({ torrents: selection, type: "category" })}
        >
          <Icon name="grid" />
          Change category…
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={busy}
          onClick={() => setModal({ torrents: selection, type: "tags" })}
        >
          <Icon name="edit" />
          Edit tags…
        </DropdownMenuItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        {SELECTION_CHECKS.map(([action, icon, label]) => (
          <DropdownMenuItem
            disabled={busy}
            key={action}
            onClick={() => void runBulk({ action, ids })}
          >
            <Icon name={icon} />
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem
          disabled={busy}
          onClick={() => setModal({ torrents: selection, type: "remove" })}
          variant="destructive"
        >
          <Icon name="trash" />
          Remove {torrentCount(selection.length)}…
        </DropdownMenuItem>
      </DropdownMenuGroup>
    </>
  );
}

export function TorrentLibraryMenu({
  model,
  children,
}: {
  children: ReactElement;
  model: ReturnType<typeof useTorrentLibrary>;
}) {
  const { act, destinations, manage, pending, picked, scoped, selection, setModal } = model;
  const [pointed, setPointed] = useState<string | null>(null);
  const items = (id: string | null | undefined) => {
    const torrent = scoped.find((item) => item.id === id);
    return torrent ? (
      <TorrentMenuItems
        act={act}
        busy={pending.has(torrent.id)}
        destinations={destinations}
        open={setModal}
        torrent={torrent}
      />
    ) : null;
  };
  const point = (event: SyntheticEvent<HTMLElement> & { preventBaseUIHandler: () => void }) => {
    const id =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-id]")?.dataset.id
        : undefined;
    if (id) {
      setPointed(id);
    } else {
      event.preventBaseUIHandler();
    }
  };
  return (
    <>
      <ContextMenu disabled={!manage}>
        <ContextMenuTrigger onContextMenu={point} onTouchStart={point} render={children} />
        <ContextMenuContent className="w-56">
          {selection.length > 1 && pointed !== null && picked.has(pointed) ? (
            <SelectionMenuItems model={model} />
          ) : (
            items(pointed)
          )}
        </ContextMenuContent>
      </ContextMenu>
      <Menu.Root handle={libraryMenu}>
        {({ payload }) => (
          <DropdownMenuContent align="end" className="w-56">
            {items(payload)}
          </DropdownMenuContent>
        )}
      </Menu.Root>
    </>
  );
}

export function TorrentLibraryMenuTrigger({
  tabIndex,
  torrent,
}: {
  tabIndex: 0 | -1;
  torrent: LibraryTorrent;
}) {
  return (
    <ActionTooltip>
      <Menu.Trigger
        aria-label={`More actions for ${torrent.name}`}
        handle={libraryMenu}
        payload={torrent.id}
        render={
          <Button
            className="[&:not(:hover,:focus-visible)]:text-muted-foreground"
            size="icon-sm"
            tabIndex={tabIndex}
            type="button"
            variant="ghost"
          />
        }
      >
        <Icon name="more" size={15} />
      </Menu.Trigger>
    </ActionTooltip>
  );
}
