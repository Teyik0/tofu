import { defineRoute } from "@teyik0/furin";
import { Link, useRouter } from "@teyik0/furin/link";
import { cn } from "cn";
import { useAtomValue } from "jotai";
import {
  DownloadIcon,
  FilePlusIcon,
  GlobeIcon,
  ListFilterIcon,
  PaletteIcon,
  PlugIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  WaypointsIcon,
} from "lucide-react";
import { useCallback } from "react";

import { SidebarToggle } from "../../components/sidebar-toggle";
import { buttonVariants } from "../../components/ui/button";
import { sessionAtom } from "../../state/workspace";

const sections = [
  { icon: SlidersHorizontalIcon, label: "General", to: "/settings" },
  { icon: ListFilterIcon, label: "Preferences", to: "/settings/preferences" },
  { icon: PlugIcon, label: "Plugins", to: "/settings/plugins" },
  { icon: PaletteIcon, label: "Appearance", to: "/settings/appearance" },
  { icon: DownloadIcon, label: "Downloads", to: "/settings/downloads" },
  { icon: FilePlusIcon, label: "Create torrent", to: "/settings/create" },
  { icon: WaypointsIcon, label: "BitTorrent", to: "/settings/bittorrent" },
  { icon: GlobeIcon, label: "Connections", to: "/settings/connections" },
  { icon: RefreshCwIcon, label: "Updates", to: "/settings/updates" },
] as const;

export const route = defineRoute("/settings")
  .config({ mode: "ssr" })
  .layout(({ children, path }) => {
    const router = useRouter();
    const session = useAtomValue(sessionAtom);
    const server = session?.server.name;
    // Plugins and their credentials are only shown to administrators.
    const visibleSections = sections.filter(
      (section) => section.to !== "/settings/plugins" || session?.capabilities.administer,
    );
    const revealActiveSection = useCallback(
      (navigation: HTMLElement) => {
        // The narrow layout scrolls the sections horizontally; keep the current one in view.
        const reveal = () => {
          const link = navigation.querySelector<HTMLElement>(`[href="${CSS.escape(path)}"]`);
          if (link && navigation.scrollWidth > navigation.clientWidth) {
            navigation.scrollLeft = link.offsetLeft - 16;
          }
        };
        // Reveal again when the layout resizes or a section, such as Plugins, is added.
        const resizes = new ResizeObserver(reveal);
        const additions = new MutationObserver(reveal);
        resizes.observe(navigation);
        additions.observe(navigation, { childList: true });
        return () => {
          resizes.disconnect();
          additions.disconnect();
        };
      },
      [path],
    );
    const redirectToUpdates = useCallback(
      (element: HTMLDivElement | null) => {
        if (!element) {
          return;
        }
        if (path === "/settings" && window.location.hash === "#updates") {
          window.history.replaceState(null, "", window.location.pathname + window.location.search);
          void router.navigate({ replace: true, to: "/settings/updates" });
        }
      },
      [path, router.navigate],
    );

    return (
      <div className="@container/settings flex h-svh min-h-0 min-w-0 flex-col overflow-hidden md:h-[calc(100svh-16px)]">
        <header className="flex shrink-0 items-center gap-3 px-5 pt-4 pb-3.5 max-md:px-3">
          <SidebarToggle className="md:hidden" />
          <h1 className="min-w-0 flex-1 truncate text-[21px]/[1.15] font-bold tracking-[-0.03em]">
            Settings
          </h1>
          {server ? (
            <span className="border-border bg-muted rounded-[5px] border px-[7px] py-1 text-[10px] whitespace-nowrap max-[620px]:hidden">
              Server: {server}
            </span>
          ) : null}
        </header>
        <div className="grid min-h-0 flex-1 grid-rows-[auto_minmax(0,1fr)] @2xl/settings:grid-cols-[200px_minmax(0,1fr)] @2xl/settings:grid-rows-1">
          <nav
            aria-label="Settings sections"
            className="relative flex flex-row gap-1 overflow-x-auto overscroll-x-contain border-b border-(--line) px-3 pb-3 @2xl/settings:flex-col @2xl/settings:overflow-x-hidden @2xl/settings:overflow-y-auto @2xl/settings:border-b-0 @2xl/settings:pt-1 @2xl/settings:pb-4"
            ref={revealActiveSection}
          >
            {visibleSections.map(({ to, label, icon: Icon }) => (
              <Link
                aria-current={path === to ? "page" : undefined}
                className={cn(
                  buttonVariants({ variant: path === to ? "secondary" : "ghost" }),
                  "h-8 shrink-0 justify-start gap-2.5 rounded-[9px] px-2.5 text-[13px] has-data-[icon=inline-start]:pl-2.5 max-md:min-h-11",
                )}
                key={to}
                preload={false}
                resetScroll={false}
                to={to}
              >
                <Icon data-icon="inline-start" />
                {label}
              </Link>
            ))}
          </nav>
          <main className="min-h-0 min-w-0 overflow-y-auto overscroll-contain">
            <div className="[&_[data-slot=field-legend]]:text-muted-foreground mx-auto flex w-[min(100%,880px)] flex-col gap-7 px-10 pt-4 pb-16 max-[760px]:px-5 max-[760px]:pb-10 max-[520px]:pb-[max(32px,env(safe-area-inset-bottom))] [&_[data-slot=field-legend]]:mb-4 [&_[data-slot=field-legend]]:pl-5 [&_[data-slot=field-legend]]:text-[13px] [&_[data-slot=field-legend]]:font-normal [&>div:not([hidden])]:flex [&>div:not([hidden])]:flex-col [&>div:not([hidden])]:gap-8">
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
                      "/settings": `Applies to ${server ?? "this server"}. Changes apply automatically.`,
                      "/settings/appearance":
                        "Applies to this device. Changes apply automatically.",
                      "/settings/bittorrent": "Choose how Tofu connects to peers.",
                      "/settings/connections": `Share ${server ?? "this server"}'s library and play from another Tofu or browser.`,
                      "/settings/create":
                        "Share an existing file or folder. Hashing reads the selected content and may take a while for large folders.",
                      "/settings/plugins": `Enable the sources and integrations ${server ?? "this server"} uses.`,
                      "/settings/preferences":
                        "New rules and AniList tracking start from these settings. Existing rules keep their own; edit a rule to change it.",
                      "/settings/downloads": `Applies to ${server ?? "this server"}. Changes apply automatically.`,
                      "/settings/updates": "Check for and install new versions of Tofu.",
                    }[path]
                  }
                </p>
              </header>
              {children}
            </div>
          </main>
        </div>
      </div>
    );
  });
