import { Provider, useAtomValue } from "jotai";
import type { CSSProperties, ReactNode } from "react";
import { useState } from "react";

import type { LibraryState } from "../api/modules/torrents/helpers/projection";
import { destinationFromPath, isSettingsPath, threadFromPath } from "../lib/navigation";
import type { DevicePreferences } from "../state/workspace";
import { createTofuStore, dashboardAtom, sessionAtom } from "../state/workspace";
import { DestinationSidebar } from "./destinations/destination-sidebar";
import { GlobalSearch } from "./global-search";
import { OpenedTorrents } from "./opened-torrents";
import { TelemetryPrompt } from "./telemetry";
import { TofuStateSync } from "./tofu-state-sync";
import { TorrentDrop } from "./torrent-drop";
import { SidebarInset, SidebarProvider } from "./ui/sidebar";
import { TooltipProvider } from "./ui/tooltip";
import { WorkspaceDialogs } from "./workspace-dialogs";

export function WorkspaceLayout({
  children,
  loaded,
  path,
  preferences,
}: {
  children: ReactNode;
  loaded: LibraryState;
  path: string;
  preferences: DevicePreferences;
}) {
  const [store] = useState(() => createTofuStore(loaded, preferences));
  const dashboard = useAtomValue(dashboardAtom, { store }) ?? {
    ...loaded,
    detailHost: null,
    host: null,
  };
  const capabilities = useAtomValue(sessionAtom, { store })?.capabilities;
  const activeDestination = destinationFromPath(path, dashboard.server.id);
  const thread = threadFromPath(path);
  const remoteThread = thread && thread.serverId !== dashboard.server.id ? thread : null;
  return (
    <Provider store={store}>
      <TofuStateSync dashboard={loaded} path={path} />
      <TooltipProvider>
        <SidebarProvider
          style={{ "--sidebar-width": "232px", "--sidebar-width-icon": "56px" } as CSSProperties}
        >
          {/* The full-screen player stays inside the inset's stacking context, under a fixed sidebar. */}
          {!path.startsWith("/player/") && (
            <DestinationSidebar
              active={isSettingsPath(path) ? "settings" : activeDestination}
              data={dashboard}
              remoteThread={remoteThread}
            />
          )}
          <SidebarInset className="isolate min-w-0 overflow-hidden before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:-z-1 before:h-[220px] before:bg-[radial-gradient(60%_100%_at_20%_0%,var(--glow),transparent_70%)] md:peer-data-[variant=inset]:rounded-2xl md:peer-data-[variant=inset]:border md:peer-data-[variant=inset]:border-(--line) md:peer-data-[variant=inset]:shadow-(--raised-shadow) md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ml-0.5">
            {children}
          </SidebarInset>
          {remoteThread === null && (
            <>
              <TorrentDrop activeDestination={activeDestination} serverId={dashboard.server.id} />
              <WorkspaceDialogs activeDestination={activeDestination} dashboard={dashboard} />
              {capabilities?.hostNative ? <OpenedTorrents serverId={dashboard.server.id} /> : null}
              <GlobalSearch activeDestination={activeDestination} dashboard={dashboard} />
              {capabilities?.owner && !path.startsWith("/player/") ? <TelemetryPrompt /> : null}
            </>
          )}
        </SidebarProvider>
      </TooltipProvider>
    </Provider>
  );
}
