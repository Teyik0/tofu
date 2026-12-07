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
        {/* Every section opens with the same heading. */}
        <header className="flex flex-col gap-1.5">
          <h2 className="text-[24px] font-semibold tracking-[-0.6px]">
            {sections.find((section) => section.to === path)?.label}
          </h2>
          <p className="text-muted-foreground text-[13px] leading-normal">
            {
              {
                "/options": `Applies to ${server ?? "this server"}. Changes apply automatically.`,
                "/options/appearance": "Applies to this device. Changes apply automatically.",
                "/options/bittorrent": "Choose how Tofu connects to peers.",
                "/options/connections": `Share ${server ?? "this server"}'s library and play from another Tofu or browser.`,
                "/options/create":
                  "Share an existing file or folder. Hashing reads the selected content and may take a while for large folders.",
                "/options/preferences":
                  "New rules and AniList tracking start from these settings. Existing rules keep their own; edit a rule to change it.",
                "/options/downloads": `Applies to ${server ?? "this server"}. Changes apply automatically.`,
                "/options/updates": "Check for and install new versions of Tofu.",
              }[path]
            }
          </p>
        </header>
        {children}
      </SettingsLayout>
    );
  });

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
