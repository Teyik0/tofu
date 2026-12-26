import { useQuery } from "@teyik0/furin/client";
import { Link } from "@teyik0/furin/link";
import { ListFilterIcon, ServerIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useMemo } from "react";

import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import type { ThreadSelection } from "../lib/navigation";
import { DestinationIcon } from "./destinations/destination-icon";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { SidebarMenuItem } from "./ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

function SidebarRemoteServer({
  activeRemoteThread,
  server,
  visible,
  duplicateNames,
  onNamesChange,
}: {
  activeRemoteThread: ThreadSelection | null;
  server: { alias: string; name: string; serverId: string };
  visible: boolean;
  duplicateNames: ReadonlySet<string>;
  onNamesChange: (serverId: string, names: readonly string[] | null) => void;
}) {
  const { data, error } = useQuery(api.desktop.servers({ id: server.serverId }).state.get.live());
  const state = error ? null : data;
  const snapshot = state?.connection === "ready" ? state.snapshot : null;
  const names = useMemo(
    () => (snapshot ? snapshot.threads.map((thread) => thread.name) : null),
    [snapshot],
  );
  // Re-attaches whenever the names change; the cleanup clears this server's names on unmount.
  const reportThreadNames = useCallback(() => {
    onNamesChange(server.serverId, names);
    return () => onNamesChange(server.serverId, null);
  }, [names, onNamesChange, server.serverId]);

  const name = server.alias || state?.server.name || server.name;
  let item: ReactNode = null;
  if (visible && snapshot) {
    const role = snapshot.capabilities.administer
      ? "Administration"
      : snapshot.capabilities.manage
        ? "Management"
        : "Playback";

    const counts = new Map<string, number>();
    for (const torrent of snapshot.torrents) {
      counts.set(torrent.destinationId, (counts.get(torrent.destinationId) ?? 0) + 1);
    }

    item = snapshot.threads.map((thread) => {
      const active =
        activeRemoteThread?.serverId === server.serverId &&
        activeRemoteThread.threadId === thread.id;
      return (
        <SidebarMenuItem key={`${server.serverId}:${thread.id}`}>
          <Tooltip>
            <TooltipTrigger
              render={
                <Link
                  aria-current={active ? "page" : undefined}
                  aria-label={`${thread.name} · ${name}`}
                  className="text-sidebar-foreground focus-visible:ring-sidebar-ring hover:text-foreground data-[active=true]:text-foreground data-[active=true]:bg-card [&>svg:first-child]:text-muted-foreground data-[active=true]:[&>svg:first-child]:text-primary flex h-8 w-full items-center gap-2.5 rounded-[9px] px-2 text-left text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 ease-[ease] outline-none group-data-[collapsible=icon]:size-9! group-data-[collapsible=icon]:min-h-0! group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0 hover:bg-(--sidebar-accent) focus-visible:ring-2 data-[active=true]:shadow-(--raised-shadow) data-[ambiguous=true]:h-auto data-[ambiguous=true]:min-h-11 [&>svg:first-child]:size-4"
                  data-active={active}
                  data-ambiguous={duplicateNames.has(thread.name)}
                  params={{ serverId: server.serverId, threadId: thread.id }}
                  resetScroll={false}
                  to="/thread/:serverId/:threadId"
                >
                  <DestinationIcon name={thread.icon} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 group-data-[collapsible=icon]:hidden">
                    <span className="truncate">{thread.name}</span>
                    {duplicateNames.has(thread.name) ? (
                      <small className="text-muted-foreground truncate text-[10px]">{name}</small>
                    ) : null}
                  </span>
                  <ServerIcon
                    aria-hidden="true"
                    className="text-muted-foreground size-3! group-data-[collapsible=icon]:hidden"
                  />
                  <span className="text-muted-foreground font-mono text-[11px] tabular-nums group-data-[collapsible=icon]:hidden">
                    {counts.get(thread.id) ?? 0}
                  </span>
                </Link>
              }
            />
            <TooltipContent side="right" sideOffset={10}>
              <div className="space-y-1">
                <strong className="block">{thread.name}</strong>
                <p>{name}</p>
                <p>{role} · Connected</p>
              </div>
            </TooltipContent>
          </Tooltip>
        </SidebarMenuItem>
      );
    });
  } else if (visible && (error || (state && state.connection !== "connecting"))) {
    item = (
      <SidebarMenuItem className="group-data-[collapsible=icon]:hidden">
        <p
          className="text-muted-foreground flex items-center gap-2 px-2 py-2 text-[11.5px]"
          role="status"
          title={
            error ? errorMessage(error, "Unable to read this server") : state?.failure?.body.detail
          }
        >
          <i aria-hidden="true" className="size-[7px] shrink-0 rounded-full bg-(--paused)" />
          {name} · {state?.connection === "unauthorized" ? "Access required" : "Unavailable"}
        </p>
      </SidebarMenuItem>
    );
  }

  return (
    <>
      <span aria-hidden="true" className="hidden" ref={reportThreadNames} />
      {item}
    </>
  );
}

export function SidebarRemoteServers({
  activeRemoteThread,
  currentServerId,
  selectedServerId,
  duplicateNames,
  onNamesChange,
}: {
  activeRemoteThread: ThreadSelection | null;
  currentServerId: string;
  selectedServerId: string | null;
  duplicateNames: ReadonlySet<string>;
  onNamesChange: (serverId: string, names: readonly string[] | null) => void;
}) {
  const { data, error } = useQuery(api.desktop.servers.get.live());
  if (error) {
    return (
      <SidebarMenuItem>
        <p className="text-destructive px-2 py-2 text-xs" role="alert">
          {errorMessage(error, "Unable to read saved servers")}
        </p>
      </SidebarMenuItem>
    );
  }
  return data?.servers
    .filter((server) => server.serverId !== currentServerId)
    .map((server) => (
      <SidebarRemoteServer
        activeRemoteThread={activeRemoteThread}
        duplicateNames={duplicateNames}
        key={server.serverId}
        onNamesChange={onNamesChange}
        server={server}
        visible={selectedServerId === null || selectedServerId === server.serverId}
      />
    ));
}

export function SidebarServerFilter({
  currentServer,
  selectedServerId,
  onChange,
}: {
  currentServer: { id: string; name: string };
  selectedServerId: string | null;
  onChange: (serverId: string | null) => void;
}) {
  const { data, error } = useQuery(api.desktop.servers.get.live());
  const servers = error
    ? []
    : (data?.servers ?? []).filter((server) => server.serverId !== currentServer.id);

  // Re-attaches whenever its inputs change to clear a forgotten server selection.
  const resetForgottenServer = useCallback(
    (element: HTMLElement | null) => {
      if (!element) {
        return;
      }
      if (
        !error &&
        data &&
        selectedServerId !== null &&
        selectedServerId !== currentServer.id &&
        !data.servers.some((server) => server.serverId === selectedServerId)
      ) {
        onChange(null);
      }
    },
    [currentServer.id, data, error, onChange, selectedServerId],
  );

  const selected = servers.find((server) => server.serverId === selectedServerId);
  const selectedName =
    selectedServerId === null
      ? "All servers"
      : selectedServerId === currentServer.id
        ? "This computer"
        : selected?.alias || selected?.name || "Selected server";

  return (
    <>
      <span aria-hidden="true" className="hidden" ref={resetForgottenServer} />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label={`Filter threads: ${selectedName}`}
              className="text-muted-foreground size-5! data-[active=true]:text-(--olive)"
              data-active={selectedServerId !== null}
              disabled={!(data || error)}
              size="icon"
              title={`Filter threads: ${selectedName}`}
              type="button"
              variant="ghost"
            />
          }
        >
          <ListFilterIcon className="size-3.5!" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuRadioGroup
            onValueChange={(value: string) => onChange(value === "all" ? null : value)}
            value={selectedServerId ?? "all"}
          >
            <DropdownMenuRadioItem value="all">All servers</DropdownMenuRadioItem>
            <DropdownMenuSeparator />
            <DropdownMenuRadioItem title={currentServer.name} value={currentServer.id}>
              This computer
            </DropdownMenuRadioItem>
            {servers.map((server) => (
              <DropdownMenuRadioItem key={server.serverId} value={server.serverId}>
                <span className="truncate">{server.alias || server.name}</span>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          {error ? (
            <p className="text-destructive px-2 py-2 text-xs" role="alert">
              {errorMessage(error, "Unable to read saved servers")}
            </p>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
