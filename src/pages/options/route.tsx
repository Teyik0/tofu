import { defineRoute } from "@teyik0/furin";
import { useRouter } from "@teyik0/furin/link";
import { useAtomValue } from "jotai";
import {
  DownloadIcon,
  FilePlusIcon,
  GlobeIcon,
  ListFilterIcon,
  PaletteIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  WaypointsIcon,
} from "lucide-react";
import { useCallback } from "react";

import { SettingsLayout } from "../../components/settings-layout";
import { sessionAtom } from "../../state/workspace";

const sections = [
  { icon: SlidersHorizontalIcon, label: "General", to: "/options" },
  { icon: ListFilterIcon, label: "Preferences", to: "/options/preferences" },
  { icon: PaletteIcon, label: "Appearance", to: "/options/appearance" },
  { icon: DownloadIcon, label: "Downloads", to: "/options/downloads" },
  { icon: FilePlusIcon, label: "Create torrent", to: "/options/create" },
  { icon: WaypointsIcon, label: "BitTorrent", to: "/options/bittorrent" },
  { icon: GlobeIcon, label: "Connections", to: "/options/connections" },
  { icon: RefreshCwIcon, label: "Updates", to: "/options/updates" },
] as const;

export const route = defineRoute("/options")
  .config({ mode: "ssr" })
  .layout(({ children, path }) => {
    const router = useRouter();
    const server = useAtomValue(sessionAtom)?.server.name;
    const redirectToUpdates = useCallback(
      (element: HTMLDivElement | null) => {
        if (!element) {
          return;
        }
        if (path === "/options" && window.location.hash === "#updates") {
          window.history.replaceState(null, "", window.location.pathname + window.location.search);
          void router.navigate({ replace: true, to: "/options/updates" });
        }
      },
      [path, router.navigate],
    );

    return (
      <SettingsLayout
        actions={
          server ? (
            <span className="border-border bg-muted rounded-[5px] border px-[7px] py-1 text-[10px] whitespace-nowrap max-[620px]:hidden">
              Server: {server}
            </span>
          ) : null
        }
        navigationLabel="Settings sections"
        path={path}
        sections={sections}
        title="Settings"
      >
        {/* The redirect runs from this always-attached node: it must not wait for the session. */}
        <div hidden ref={redirectToUpdates} />
        {(path === "/options" || path === "/options/downloads") && server ? (
          <p className="text-muted-foreground mb-3 text-[13px]">
            Applies to {server}. Changes apply automatically.
          </p>
        ) : null}
        {path === "/options/appearance" ? (
          <p className="text-muted-foreground mb-3 text-[13px]">
            Applies to this device. Changes apply automatically.
          </p>
        ) : null}
        {children}
      </SettingsLayout>
    );
  });
