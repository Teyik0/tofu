import { Menu } from "@base-ui/react/menu";
import { useMutation } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import type { ReactElement, SyntheticEvent } from "react";
import { useState } from "react";

import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import type { DetailActionsProps } from "../hooks/use-detail-actions";
import type { useTorrentLibrary } from "../hooks/use-torrent-library";
import { api } from "../lib/client";
import { sessionAtom } from "../state/workspace";
import { ActionTooltip } from "./action-tooltip";
import { repairLabel } from "./format";
import { Icon } from "./icon";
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
  const verify = useMutation(endpoint.verify.post);
  const announce = useMutation(endpoint.announce.post);
  const queue = useMutation(endpoint.queue.post);
  const options = useMutation(endpoint.options.patch);
  const organize = useMutation(endpoint.organization.put);
  const stopped = torrent.status === "paused" || torrent.status === "error";
  const transfer = torrent.storageIssue ? repair : stopped ? resume : pause;
  const copyMagnet = async () => {
    const magnet = async () => {
      const { data, error } = await endpoint.host.get();
      if (error) {
        throw error;
      }
      return new Blob([data.magnet], { type: "text/plain" });
    };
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
        <DropdownMenuSub>
          <DropdownMenuSubTrigger disabled={busy}>
            <Icon name="grid" />
            Category
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-w-60">
            <DropdownMenuRadioGroup
              onValueChange={(value: string) =>
                void act(torrent.id, () =>
                  organize.mutateAsync({
                    autoManaged: torrent.autoManaged,
                    categoryId: value === UNCATEGORIZED ? null : value,
                    tags: torrent.tags,
                  }),
                )
              }
              value={torrent.categoryId ?? UNCATEGORIZED}
            >
              {[{ id: UNCATEGORIZED, name: "Uncategorized" }, ...destinations].map(
                ({ id, name }) => (
                  <DropdownMenuRadioItem closeOnClick key={id} value={id}>
                    <span className="truncate">{name}</span>
                  </DropdownMenuRadioItem>
                ),
              )}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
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
          onClick={() => void act(torrent.id, () => verify.mutateAsync())}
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
        <DropdownMenuItem onClick={() => open({ torrent, type: "remove" })} variant="destructive">
          <Icon name="trash" />
          Remove torrent…
        </DropdownMenuItem>
      </DropdownMenuGroup>
    </>
  );
}

export function TorrentLibraryMenu({
  model: { act, destinations, pending, scoped, setModal },
  children,
}: {
  children: ReactElement;
  model: ReturnType<typeof useTorrentLibrary>;
}) {
  const manage = useAtomValue(sessionAtom)?.capabilities.manage === true;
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
        <ContextMenuContent className="w-56">{items(pointed)}</ContextMenuContent>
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

export function TorrentLibraryMenuTrigger({ torrent }: { torrent: LibraryTorrent }) {
  const manage = useAtomValue(sessionAtom)?.capabilities.manage === true;
  if (!manage) {
    return null;
  }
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
