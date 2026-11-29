import { Link, useRouter } from "@teyik0/furin/link";
import { cn } from "cn";
import { useAtomValue } from "jotai";
import type { LucideIcon } from "lucide-react";
import { ArrowLeftIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback } from "react";

import { backToWorkspace } from "../lib/navigation";
import { settingsBackPathAtom } from "../state/workspace";
import { Logo } from "./icon";
import { Button, buttonVariants } from "./ui/button";
import { SidebarUpdateAction } from "./updates";

type SettingsPath =
  | "/options"
  | "/options/preferences"
  | "/options/appearance"
  | "/options/downloads"
  | "/options/create"
  | "/options/bittorrent"
  | "/options/connections"
  | "/options/updates"
  | "/plugins";

export function SettingsLayout({
  title,
  path,
  sections,
  navigationLabel,
  contentClassName,
  actions,
  children,
}: {
  title: string;
  path: string;
  sections: readonly { icon: LucideIcon; label: string; to: SettingsPath }[];
  navigationLabel: string;
  contentClassName?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const revealActiveSection = useCallback(
    (navigation: HTMLElement) => {
      const mobile = window.matchMedia("(max-width: 520px)");
      const reveal = () => {
        if (mobile.matches) {
          navigation.querySelector(`[href="${CSS.escape(path)}"]`)?.scrollIntoView({
            block: "nearest",
            inline: "nearest",
          });
        }
      };
      reveal();
      mobile.addEventListener("change", reveal);
      return () => mobile.removeEventListener("change", reveal);
    },
    [path],
  );
  const router = useRouter();
  const backPath = useAtomValue(settingsBackPathAtom);
  const section = sections.find((item) => item.to === path)?.label;
  return (
    <div className="bg-background text-foreground grid h-svh w-full grid-cols-[230px_minmax(0,1fr)] overflow-hidden max-[760px]:grid-cols-[175px_minmax(0,1fr)] max-[520px]:grid-cols-[minmax(0,1fr)] max-[520px]:grid-rows-[auto_minmax(0,1fr)]">
      <aside className="border-border bg-sidebar flex min-h-0 flex-col gap-7 overflow-y-auto border-r px-3 pt-6 pb-4 max-[520px]:grid max-[520px]:grid-cols-[minmax(0,1fr)_auto] max-[520px]:gap-3 max-[520px]:overflow-hidden max-[520px]:border-r-0 max-[520px]:border-b max-[520px]:px-4 max-[520px]:py-3">
        <div className="flex items-center gap-3 px-3 text-[16px] max-[520px]:p-0">
          <Logo />
          <strong>Tofu</strong>
        </div>
        <nav
          aria-label={navigationLabel}
          className="flex flex-col gap-1 max-[520px]:col-span-full max-[520px]:row-[2] max-[520px]:min-w-0 max-[520px]:scroll-px-1 max-[520px]:flex-row max-[520px]:flex-nowrap max-[520px]:overflow-x-auto max-[520px]:overscroll-x-contain"
          ref={revealActiveSection}
        >
          {sections.map(({ to, label, icon: Icon }) => (
            <Link
              aria-current={path === to ? "page" : undefined}
              className={cn(
                buttonVariants({ variant: path === to ? "secondary" : "ghost" }),
                "h-[38px] justify-start gap-3 px-3 has-data-[icon=inline-start]:pl-3 max-[520px]:min-h-11",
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
        <div className="mt-auto flex items-center justify-between gap-2 max-[520px]:col-[2] max-[520px]:row-[1] max-[520px]:mt-0 max-[520px]:[&_[data-slot=button]]:min-h-11">
          <Button
            className="justify-start"
            onClick={() => void backToWorkspace(router, backPath)}
            variant="ghost"
          >
            <ArrowLeftIcon data-icon="inline-start" />
            Back
          </Button>
          <SidebarUpdateAction />
        </div>
      </aside>
      <main className="min-h-0 min-w-0 overflow-y-auto overscroll-contain">
        <header className="sticky top-0 z-2 flex h-[72px] items-center justify-between gap-4 border-b border-transparent bg-[color-mix(in_srgb,var(--background)_88%,transparent)] px-7 backdrop-blur-[12px] max-[760px]:px-5 max-[520px]:h-auto max-[520px]:min-h-14 max-[520px]:flex-wrap max-[520px]:gap-2 max-[520px]:py-3">
          <h1 className="[&_span]:text-muted-foreground flex items-center gap-4 text-[14px] font-medium [&_span]:font-normal">
            <span>{title}</span>
            {section !== title && (
              <>
                <span aria-hidden="true">/</span>
                {section}
              </>
            )}
          </h1>
          {actions}
        </header>
        <div
          className={cn(
            "[&_[data-slot=field-legend]]:text-muted-foreground mx-auto flex w-[min(100%,960px)] flex-col gap-7 px-12 pt-7 pb-16 max-[760px]:px-5 max-[760px]:pt-5 max-[760px]:pb-10 max-[520px]:pb-[max(32px,env(safe-area-inset-bottom))] [&_[data-slot=field-legend]]:mb-4 [&_[data-slot=field-legend]]:pl-4 [&_[data-slot=field-legend]]:text-[13px] [&_[data-slot=field-legend]]:font-normal [&>div:not([hidden])]:flex [&>div:not([hidden])]:flex-col [&>div:not([hidden])]:gap-8",
            contentClassName,
          )}
        >
          {children}
        </div>
      </main>
    </div>
  );
}
