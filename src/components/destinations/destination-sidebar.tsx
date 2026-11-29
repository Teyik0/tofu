import { Link, useRouter } from "@teyik0/furin/link";
import { cn } from "cn";
import { useAtomValue, useSetAtom } from "jotai";
import {
  HardDriveIcon,
  LayersIcon,
  PencilIcon,
  PlugIcon,
  PlusIcon,
  SettingsIcon,
  Trash2Icon,
} from "lucide-react";
import type { MouseEvent } from "react";
import {
  memo,
  startTransition,
  useActionState,
  useCallback,
  useState,
  useSyncExternalStore,
} from "react";

import { version } from "../../../package.json";
import type { Destination } from "../../api/modules/destinations/model";
import type { LiveState } from "../../api/modules/torrents/projection";
import { useAsyncAction } from "../../hooks/use-async-action";
import { errorMessage } from "../../lib/errors";
import type { ThreadSelection } from "../../lib/navigation";
import { isSupersededNavigation, showDestination } from "../../lib/navigation";
import type { ModalKind } from "../../state/workspace";
import {
  anilistBackPathAtom,
  anilistHasUpdatesAtom,
  connectionAtom,
  modalAtom,
  sessionAtom,
} from "../../state/workspace";
import { ActionTooltip } from "../action-tooltip";
import { AniListIcon } from "../anilist/icon";
import { bytes } from "../format";
import { GlobalSearchTrigger } from "../global-search";
import { Logo } from "../icon";
import { useDeleteDestination } from "../modals/delete-destination-modal";
import { SidebarRemoteServers, SidebarServerFilter } from "../sidebar-remote-servers";
import { SidebarToggle } from "../sidebar-toggle";
import { Button } from "../ui/button";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from "../ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { SidebarUpdateAction } from "../updates";
import { DestinationIcon } from "./destination-icon";
import { DestinationMenu } from "./destination-menu";

const NAV_ITEM =
  "text-sidebar-foreground h-8 gap-2.5 rounded-[9px] px-2 text-[13px] font-medium transition-[background-color,color,box-shadow] duration-150 ease-[ease] hover:bg-(--sidebar-accent) hover:text-foreground data-active:bg-card data-active:text-foreground data-active:shadow-(--raised-shadow) group-data-[collapsible=icon]:size-9! [&>svg]:size-4! [&>svg]:text-muted-foreground data-active:[&>svg]:text-primary";

// The Shift key is a window-level fact, shared by every sidebar listening to the same events.
let shiftHeldSnapshot = false;
const getShiftHeldSnapshot = () => shiftHeldSnapshot;
const getShiftHeldServerSnapshot = () => false;

function subscribeToShift(onChange: () => void) {
  const update = (event: KeyboardEvent) => {
    if (event.shiftKey !== shiftHeldSnapshot) {
      shiftHeldSnapshot = event.shiftKey;
      onChange();
    }
  };
  const release = () => {
    if (shiftHeldSnapshot) {
      shiftHeldSnapshot = false;
      onChange();
    }
  };
  window.addEventListener("keydown", update);
  window.addEventListener("keyup", update);
  window.addEventListener("blur", release);
  return () => {
    window.removeEventListener("keydown", update);
    window.removeEventListener("keyup", update);
    window.removeEventListener("blur", release);
  };
}

/** Replaces the torrent count on hover; Shift-clicking Delete skips the confirmation dialog. */
function DestinationThreadActions({
  activeDestination,
  destination,
  serverId,
  deletable,
  immediate,
  open,
}: {
  activeDestination: string | null;
  destination: Destination;
  serverId: string;
  deletable: boolean;
  immediate: boolean;
  open: (modal: ModalKind) => void;
}) {
  const router = useRouter();
  const deleteDestination = useDeleteDestination(activeDestination);
  const { busy, error, action } = useAsyncAction("Unable to delete the tab");
  const remove = (event: MouseEvent<HTMLButtonElement>) => {
    if (!event.shiftKey) {
      open({ destination, type: "deleteDestination" });
      return;
    }
    action(async () => {
      await showDestination(
        router,
        serverId,
        await deleteDestination(destination.id),
        activeDestination,
      );
    });
  };
  return (
    <>
      <div className="pointer-events-none absolute top-4 right-1 flex -translate-y-1/2 items-center gap-0.5 opacity-0 group-focus-within/menu-item:pointer-events-auto group-focus-within/menu-item:opacity-100 group-hover/menu-item:pointer-events-auto group-hover/menu-item:opacity-100 group-data-[collapsible=icon]:hidden">
        <ActionTooltip>
          <button
            aria-label={`Edit tab ${destination.name}`}
            className="text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:bg-sidebar-accent focus-visible:text-sidebar-accent-foreground flex size-[26px] cursor-pointer items-center justify-center rounded-md transition-[background-color,color] duration-[120ms] ease-[ease] focus-visible:outline-none! [&>svg]:size-3.5!"
            onClick={() => open({ destination, type: "destination" })}
            type="button"
          >
            <PencilIcon />
          </button>
        </ActionTooltip>
        {deletable ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  aria-label={`Delete tab ${destination.name}`}
                  className="text-muted-foreground hover:text-destructive focus-visible:text-destructive data-immediate:bg-destructive data-immediate:text-background flex size-[26px] cursor-pointer items-center justify-center rounded-md transition-[background-color,color] duration-[120ms] ease-[ease] hover:bg-[color-mix(in_srgb,var(--destructive)_16%,transparent)] focus-visible:bg-[color-mix(in_srgb,var(--destructive)_16%,transparent)] focus-visible:outline-none! disabled:cursor-default disabled:opacity-50 [&>svg]:size-3.5!"
                  data-immediate={immediate || undefined}
                  disabled={busy}
                  onClick={(event) => void remove(event)}
                  type="button"
                >
                  <Trash2Icon />
                </button>
              }
            />
            <TooltipContent sideOffset={6}>
              {immediate ? "Delete now" : "Delete tab · Shift-click to skip confirmation"}
            </TooltipContent>
          </Tooltip>
        ) : null}
      </div>
      {error !== null && (
        <p className="text-destructive text-xs" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

export const DestinationSidebar = memo(
  function DestinationSidebarView({
    data,
    active,
    remoteThread,
  }: {
    data: LiveState | null;
    active: string | null;
    remoteThread: ThreadSelection | null;
  }) {
    const router = useRouter();
    const open = useSetAtom(modalAtom);
    const capabilities = useAtomValue(sessionAtom)?.capabilities;
    const aniListBackPath = useAtomValue(anilistBackPathAtom);
    const aniListHasUpdates = useAtomValue(anilistHasUpdatesAtom);
    const [selectedServerId, setSelectedServerId] = useState<string | null>(null);
    const serverFilter = capabilities?.hostNative ? selectedServerId : null;
    const showCurrentServer = serverFilter === null || serverFilter === data?.server.id;
    const [remoteNames, setRemoteNames] = useState<Record<string, readonly string[]>>({});
    const reportRemoteNames = useCallback((serverId: string, names: readonly string[] | null) => {
      setRemoteNames((previous) => {
        const current = previous[serverId];
        if (names === null) {
          if (!current) {
            return previous;
          }
          const next = { ...previous };
          delete next[serverId];
          return next;
        }
        if (
          current?.length === names.length &&
          current.every((name, index) => name === names[index])
        ) {
          return previous;
        }
        return { ...previous, [serverId]: names };
      });
    }, []);
    const nameCounts = new Map<string, number>();
    if (capabilities?.hostNative && serverFilter === null) {
      const sources = [
        data?.destinations.map((destination) => destination.name) ?? [],
        ...Object.values(remoteNames),
      ];
      for (const names of sources) {
        // Several matching threads on one server count as one origin.
        for (const name of new Set(names)) {
          nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
        }
      }
    }
    const duplicateNames = new Set(
      [...nameCounts].filter(([, count]) => count > 1).map(([name]) => name),
    );
    // Editing threads needs their host folders, which only administrators receive.
    const editable = (id: string) =>
      remoteThread === null ? data?.host?.destinations.find((item) => item.id === id) : undefined;
    const [navigationError, openPlugins] = useActionState<string | null, void>(async () => {
      try {
        await router.navigate({ to: "/plugins" });
        return null;
      } catch (cause) {
        if (isSupersededNavigation(cause)) {
          return null;
        }
        return errorMessage(cause, "Unable to open plugins");
      }
    }, null);
    const shiftHeld = useSyncExternalStore(
      subscribeToShift,
      getShiftHeldSnapshot,
      getShiftHeldServerSnapshot,
    );
    const connection = useAtomValue(connectionAtom);
    return (
      <Sidebar
        className={cn(
          "[&_svg]:shrink-0",
          "[&_[data-slot=sidebar-group-label]]:text-muted-foreground! [&_[data-slot=sidebar-group-label]]:h-auto! [&_[data-slot=sidebar-group-label]]:px-2! [&_[data-slot=sidebar-group-label]]:pb-1.5! [&_[data-slot=sidebar-group-label]]:text-[10.5px]! [&_[data-slot=sidebar-group-label]]:font-semibold! [&_[data-slot=sidebar-group-label]]:tracking-[0.08em] [&_[data-slot=sidebar-group-label]]:uppercase",
          // The context-menu wrapper breaks the peer selectors that position the badge.
          "[&_[data-slot=sidebar-menu-badge]]:text-muted-foreground! [&_[data-slot=sidebar-menu-badge]]:top-1/2! [&_[data-slot=sidebar-menu-badge]]:right-1.5! [&_[data-slot=sidebar-menu-badge]]:-translate-y-1/2 [&_[data-slot=sidebar-menu-badge]]:font-mono [&_[data-slot=sidebar-menu-badge]]:text-[11px] [&_[data-slot=sidebar-menu-badge]]:font-normal",
          "[&_[data-slot=sidebar-menu-item]:is(:hover,:focus-within)_[data-slot=sidebar-menu-badge][data-reveal]]:opacity-0",
        )}
        collapsible="icon"
        variant="inset"
      >
        <SidebarHeader className="gap-3 px-3 pt-3 pb-1 group-data-[collapsible=icon]:px-2">
          <div className="flex items-center gap-1 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-1.5">
            <Link
              aria-label="All torrents"
              className="text-foreground! flex h-9 min-w-0 flex-1 items-center gap-2.5 rounded-[9px] px-1 py-0 transition-[background-color] duration-150 ease-[ease] group-data-[collapsible=icon]:w-9 group-data-[collapsible=icon]:flex-none group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0 hover:bg-(--sidebar-accent) focus-visible:outline-offset-1 [&>img]:size-7 group-data-[collapsible=icon]:[&>span]:hidden"
              resetScroll={false}
              title="All torrents"
              to="/"
            >
              <Logo />
              <span aria-hidden="true" className="text-[17px] font-extrabold tracking-[-0.03em]">
                Tofu
              </span>
              <span
                className="text-muted-foreground ml-auto rounded-full border border-(--line) px-1.5 py-px font-mono text-[10.5px] tabular-nums"
                title={`Tofu ${version} · ${capabilities?.hostNative ? "Native app" : "Web workspace"}`}
              >
                {version}
              </span>
            </Link>
            <SidebarToggle />
          </div>
          {remoteThread === null ? <GlobalSearchTrigger /> : null}
          {data?.destinations.some((destination) => destination.pinned) && showCurrentServer ? (
            <nav aria-label="Sidebar shortcuts">
              <SidebarMenu className="flex-row flex-wrap gap-1 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-1.5 *:data-[slot=sidebar-menu-item]:w-auto">
                {data.destinations
                  .filter((destination) => destination.pinned)
                  .map((destination) => (
                    <SidebarMenuItem key={destination.id}>
                      <DestinationMenu
                        deletable={data.destinations.length > 1}
                        destination={editable(destination.id)}
                        open={open}
                      >
                        <SidebarMenuButton
                          aria-label={destination.name}
                          className="text-sidebar-foreground! hover:text-foreground! data-active:text-foreground! data-active:bg-card! data-active:[&>svg]:text-primary size-8! justify-center rounded-[9px] border border-(--line) bg-transparent! p-0 hover:bg-(--sidebar-accent)! data-active:shadow-(--raised-shadow) [&>svg]:size-4!"
                          isActive={active === destination.id}
                          render={
                            <Link
                              aria-current={active === destination.id ? "page" : undefined}
                              params={{ serverId: data.server.id, threadId: destination.id }}
                              resetScroll={false}
                              to="/thread/:serverId/:threadId"
                            />
                          }
                          tooltip={{
                            children: duplicateNames.has(destination.name)
                              ? `${destination.name} · This computer`
                              : destination.name,
                            hidden: false,
                          }}
                        >
                          <DestinationIcon name={destination.icon} />
                        </SidebarMenuButton>
                      </DestinationMenu>
                    </SidebarMenuItem>
                  ))}
              </SidebarMenu>
            </nav>
          ) : null}
        </SidebarHeader>
        <SidebarContent className="gap-3">
          <SidebarGroup className="px-3 group-data-[collapsible=icon]:px-0">
            <SidebarGroupLabel>Library</SidebarGroupLabel>
            <div className="absolute top-1.5 right-3.5 flex items-center gap-1 group-data-[collapsible=icon]:hidden">
              {capabilities?.hostNative && data ? (
                <SidebarServerFilter
                  currentServer={data.server}
                  onChange={setSelectedServerId}
                  selectedServerId={serverFilter}
                />
              ) : null}
              {data?.host && showCurrentServer && remoteThread === null ? (
                <ActionTooltip>
                  <Button
                    aria-label="Create a tab"
                    className="text-muted-foreground size-5!"
                    onClick={() => open({ destination: null, type: "destination" })}
                    size="icon"
                    type="button"
                    variant="ghost"
                  >
                    <PlusIcon className="size-3.5!" />
                  </Button>
                </ActionTooltip>
              ) : null}
            </div>
            <SidebarMenu aria-label="Destination tabs" className="gap-px">
              {data && showCurrentServer ? (
                <SidebarMenuItem>
                  <SidebarMenuButton
                    aria-label="All torrents"
                    className={NAV_ITEM}
                    isActive={active === null && remoteThread === null}
                    render={
                      <Link
                        aria-current={active === null && remoteThread === null ? "page" : undefined}
                        resetScroll={false}
                        to="/"
                      />
                    }
                    tooltip="All torrents"
                  >
                    <LayersIcon />
                    <span>All torrents</span>
                  </SidebarMenuButton>
                  <SidebarMenuBadge>{data.torrents.length}</SidebarMenuBadge>
                </SidebarMenuItem>
              ) : null}
              {data?.destinations
                .filter((destination) => !destination.pinned && showCurrentServer)
                .map((destination) => {
                  const ambiguous = duplicateNames.has(destination.name);
                  const label = ambiguous
                    ? `${destination.name} · This computer`
                    : destination.name;
                  const host = editable(destination.id);
                  return (
                    <SidebarMenuItem key={destination.id}>
                      <DestinationMenu
                        deletable={data.destinations.length > 1}
                        destination={host}
                        open={open}
                      >
                        <SidebarMenuButton
                          aria-label={label}
                          className={cn(
                            NAV_ITEM,
                            "pr-8 group-focus-within/menu-item:pr-15 group-hover/menu-item:pr-15 data-[ambiguous=true]:h-auto! data-[ambiguous=true]:min-h-11",
                          )}
                          data-ambiguous={ambiguous}
                          isActive={active === destination.id}
                          render={
                            <Link
                              aria-current={active === destination.id ? "page" : undefined}
                              params={{ serverId: data.server.id, threadId: destination.id }}
                              resetScroll={false}
                              to="/thread/:serverId/:threadId"
                            />
                          }
                          title={host?.downloadPath ?? destination.name}
                          tooltip={label}
                        >
                          <DestinationIcon name={destination.icon} />
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="truncate">{destination.name}</span>
                            {ambiguous ? (
                              <small className="text-muted-foreground truncate text-[10px] font-normal">
                                This computer
                              </small>
                            ) : null}
                          </span>
                        </SidebarMenuButton>
                      </DestinationMenu>
                      <SidebarMenuBadge data-reveal={host ? "" : undefined}>
                        {
                          data.torrents.filter(
                            (torrent) => torrent.destinationId === destination.id,
                          ).length
                        }
                      </SidebarMenuBadge>
                      {host ? (
                        <DestinationThreadActions
                          activeDestination={active}
                          deletable={data.destinations.length > 1}
                          destination={host}
                          immediate={shiftHeld}
                          open={open}
                          serverId={data.server.id}
                        />
                      ) : null}
                    </SidebarMenuItem>
                  );
                })}
            </SidebarMenu>
          </SidebarGroup>
          {capabilities?.administer ? (
            <SidebarGroup className="px-3 group-data-[collapsible=icon]:px-0">
              <SidebarGroupLabel>Watch</SidebarGroupLabel>
              <SidebarMenu aria-label="Watch" className="gap-px">
                <SidebarMenuItem>
                  <SidebarMenuButton
                    aria-label={aniListHasUpdates ? "AniList — new notifications" : "AniList"}
                    className={cn(NAV_ITEM, "[&>svg]:text-foreground!")}
                    isActive={active === "anilist"}
                    render={
                      <Link
                        aria-current={active === "anilist" ? "page" : undefined}
                        resetScroll={false}
                        to={active === "anilist" ? "/anilist" : aniListBackPath}
                      />
                    }
                    tooltip="AniList"
                  >
                    <AniListIcon />
                    <span>AniList</span>
                    {aniListHasUpdates ? (
                      <>
                        <span
                          aria-hidden="true"
                          className="ml-auto rounded-full bg-[#02a9ff] px-[7px] py-px text-[10.5px] font-bold text-white"
                        >
                          New
                        </span>
                        <i
                          aria-hidden="true"
                          className="absolute top-1 right-1 hidden size-[7px] rounded-full bg-[#02a9ff] shadow-[0_0_0_2px_var(--sidebar)] group-data-[collapsible=icon]:block"
                        />
                      </>
                    ) : null}
                  </SidebarMenuButton>
                </SidebarMenuItem>
              </SidebarMenu>
            </SidebarGroup>
          ) : null}
          {capabilities?.hostNative && data ? (
            <SidebarGroup className="px-3 group-data-[collapsible=icon]:px-0">
              <SidebarGroupLabel>Devices</SidebarGroupLabel>
              <SidebarMenu aria-label="Devices" className="gap-px">
                <SidebarRemoteServers
                  activeRemoteThread={remoteThread}
                  currentServerId={data.server.id}
                  duplicateNames={duplicateNames}
                  onNamesChange={reportRemoteNames}
                  selectedServerId={serverFilter}
                />
              </SidebarMenu>
            </SidebarGroup>
          ) : null}
        </SidebarContent>
        <SidebarFooter className="gap-2.5 px-3 pt-2 pb-3 group-data-[collapsible=icon]:px-0">
          <div className="flex items-center justify-between gap-2 rounded-xl border border-(--line) bg-(--background) px-3 py-2.5 text-[11.5px] group-data-[collapsible=icon]:hidden">
            <span className="text-muted-foreground inline-flex min-w-0 items-center gap-2 whitespace-nowrap">
              <HardDriveIcon className="size-3.5" />
              Free space
            </span>
            <strong className="font-mono font-medium whitespace-nowrap tabular-nums">
              {bytes(data?.session.freeSpace ?? null)}
            </strong>
          </div>
          <fieldset
            aria-label="Sidebar actions"
            className="text-muted-foreground flex items-center gap-1.5 px-1 text-[11.5px] group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-1 group-data-[collapsible=icon]:px-0 group-data-[collapsible=icon]:[&_button]:size-9 [&_svg]:size-4!"
          >
            {/* Collapsed, only the dot stays: its title keeps the port, version and host kind. */}
            <span
              className="flex min-w-0 items-center gap-1.5 group-data-[collapsible=icon]:py-1.5"
              title={`${connection === "connected" ? "Connected" : connection === "connecting" ? "Connecting…" : "Reconnecting…"} · ${data?.host ? `Port ${data.host.session.port}` : (data?.server.name ?? "")} · Tofu ${version} · ${capabilities?.hostNative ? "Native app" : "Web workspace"}`}
            >
              <i
                aria-hidden="true"
                className="size-[7px] shrink-0 rounded-full bg-(--paused) data-[connected=true]:bg-(--primary) data-[connected=true]:shadow-[0_0_0_3px_var(--sidebar-glow-strong)]"
                data-connected={connection === "connected"}
              />
              <span className="sr-only">
                {connection === "connected"
                  ? "Connected"
                  : connection === "connecting"
                    ? "Connecting"
                    : "Reconnecting"}
              </span>
              <span className="truncate font-mono tabular-nums group-data-[collapsible=icon]:sr-only">
                {data?.host ? `Port ${data.host.session.port}` : data?.server.name}
              </span>
            </span>
            <span className="ml-auto flex items-center gap-0.5 group-data-[collapsible=icon]:m-0 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:gap-1">
              <ActionTooltip>
                <Button
                  aria-label="Settings"
                  disabled={!data}
                  onClick={() => void router.navigate({ to: "/options" })}
                  size="icon"
                  type="button"
                  variant="ghost"
                >
                  <SettingsIcon />
                </Button>
              </ActionTooltip>
              {capabilities?.administer ? (
                <ActionTooltip>
                  <Button
                    aria-label="Plugins"
                    onClick={() => startTransition(() => openPlugins())}
                    size="icon"
                    type="button"
                    variant="ghost"
                  >
                    <PlugIcon />
                  </Button>
                </ActionTooltip>
              ) : null}
              <SidebarUpdateAction />
            </span>
          </fieldset>
          {navigationError !== null && (
            <p className="text-destructive text-xs" role="alert">
              {navigationError}
            </p>
          )}
        </SidebarFooter>
      </Sidebar>
    );
  },
  (previous, next) =>
    previous.active === next.active &&
    previous.remoteThread?.serverId === next.remoteThread?.serverId &&
    previous.remoteThread?.threadId === next.remoteThread?.threadId &&
    previous.data?.destinations === next.data?.destinations &&
    previous.data?.host === next.data?.host &&
    previous.data?.server === next.data?.server &&
    previous.data?.torrents === next.data?.torrents &&
    previous.data?.session.freeSpace === next.data?.session.freeSpace,
);
