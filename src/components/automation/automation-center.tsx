import { useQuery } from "@teyik0/furin/client";
import {
  HistoryIcon,
  InboxIcon,
  ListChecksIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  ZapIcon,
} from "lucide-react";
import { useState } from "react";

import type { LiveState } from "../../api/modules/torrents/helpers/projection";
import { api } from "../../lib/client";
import { AniListIcon } from "../anilist/icon";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "../ui/tabs";
import { AutomationDiscovery } from "./automation-discovery";
import { isPending } from "./automation-inbox";
import { AutomationRules } from "./automation-rules";
import {
  AutomationAniListSection,
  AutomationHistorySection,
  AutomationInboxSection,
  AutomationPreferencesSection,
} from "./automation-sections";

export function AutomationCenter({
  dashboard,
  destinationId,
  section,
  close,
}: {
  dashboard: LiveState;
  destinationId: string;
  section: AutomationSection;
  close: () => void;
}) {
  const { data: live, error: loadingError } = useQuery(api.automation.get.live());
  const state = live && "plugins" in live ? live : null;
  const [tab, setTab] = useState<AutomationSection>(() => section);
  const [target, setTarget] = useState(() => destinationId);
  const pending = state?.decisions.filter(isPending) ?? [];
  const panel = state ? { dashboard, onTarget: setTarget, setTab, state, target } : null;
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          close();
        }
      }}
      open
    >
      <DialogContent className="h-[min(780px,calc(100svh-48px))] max-h-none w-[min(1080px,calc(100vw-32px))] max-w-[1080px] overflow-hidden p-0 sm:max-w-[1080px]">
        <Tabs
          className="grid h-full min-h-0 grid-cols-[224px_minmax(0,1fr)] gap-0 max-[860px]:grid-cols-[minmax(0,1fr)] max-[860px]:grid-rows-[auto_minmax(0,1fr)]"
          onValueChange={(value) => setTab(value as AutomationSection)}
          orientation="vertical"
          value={tab}
        >
          <aside className="bg-sidebar [&_[data-slot=tabs-list]_[data-slot=tabs-trigger]:hover:not([data-active])]:text-foreground [&_[data-slot=tabs-list]_[data-slot=tabs-trigger][data-active]]:bg-accent [&_[data-slot=tabs-list]_[data-slot=tabs-trigger][data-active]]:text-accent-foreground [&_[data-slot=tabs-trigger]_[data-slot=badge]]:text-primary-foreground flex min-h-0 flex-col gap-[18px] border-r border-(--line) px-3 py-[22px] max-[860px]:gap-2.5 max-[860px]:border-r-0 max-[860px]:border-b max-[860px]:px-4 max-[860px]:pt-3.5 max-[860px]:pb-2.5 [&_[data-slot=tabs-list]]:w-full [&_[data-slot=tabs-list]]:items-stretch [&_[data-slot=tabs-list]]:gap-0.5 max-[860px]:[&_[data-slot=tabs-list]]:flex-row max-[860px]:[&_[data-slot=tabs-list]]:overflow-x-auto [&_[data-slot=tabs-list]_[data-slot=tabs-trigger]:hover:not([data-active])]:bg-(--surface-hover) [&_[data-slot=tabs-trigger]]:h-[34px] [&_[data-slot=tabs-trigger]]:flex-[0_0_auto] [&_[data-slot=tabs-trigger]]:justify-start [&_[data-slot=tabs-trigger]]:gap-2.5 [&_[data-slot=tabs-trigger]]:rounded-[8px] [&_[data-slot=tabs-trigger]]:border-0 [&_[data-slot=tabs-trigger]]:px-2.5 [&_[data-slot=tabs-trigger]]:py-0 [&_[data-slot=tabs-trigger]]:text-(--text-secondary) [&_[data-slot=tabs-trigger]]:after:hidden max-[860px]:[&_[data-slot=tabs-trigger]]:shrink-0 [&_[data-slot=tabs-trigger]_[data-slot=badge]]:ml-auto [&_[data-slot=tabs-trigger]_[data-slot=badge]]:h-[18px] [&_[data-slot=tabs-trigger]_[data-slot=badge]]:min-w-[18px] [&_[data-slot=tabs-trigger]_[data-slot=badge]]:bg-(--outbound) [&_[data-slot=tabs-trigger]_[data-slot=badge]]:px-1.5 [&_[data-slot=tabs-trigger]_[data-slot=badge]]:text-[10.5px] [&_[data-slot=tabs-trigger]_[data-slot=badge]]:tabular-nums [&_[data-slot=tabs-trigger]_svg]:size-4">
            <DialogHeader className="gap-1.5 px-2">
              <DialogTitle className="flex items-center gap-2 text-[16px]">
                <ZapIcon aria-hidden="true" className="text-primary size-[17px]" />
                Automations
              </DialogTitle>
              <DialogDescription className="text-[12px] leading-normal max-[860px]:hidden">
                Tofu watches your sources and downloads new releases into your threads.
              </DialogDescription>
            </DialogHeader>
            <TabsList aria-label="Automation sections" variant="line">
              {(
                [
                  ["inbox", InboxIcon, "Inbox"],
                  ["rules", ListChecksIcon, "Rules"],
                  ["anilist", AniListIcon, "AniList tracking"],
                  ["discover", SearchIcon, "Discover"],
                  ["history", HistoryIcon, "History"],
                  ["preferences", SlidersHorizontalIcon, "Preferences"],
                ] as const
              ).map(([value, Icon, label]) => (
                <TabsTrigger key={value} value={value}>
                  <Icon />
                  {label}
                  {value === "inbox" && pending.length ? <Badge>{pending.length}</Badge> : null}
                </TabsTrigger>
              ))}
            </TabsList>
          </aside>

          <div className="flex min-h-0 min-w-0 flex-col">
            {loadingError ? (
              <Alert variant="destructive">
                <AlertDescription>Unable to load automations</AlertDescription>
              </Alert>
            ) : null}
            {panel ? (
              <>
                <AutomationInboxSection {...panel} />
                <AutomationRules key={target} {...panel} />
                <AutomationAniListSection {...panel} />
                <AutomationDiscovery {...panel} />
                <AutomationHistorySection {...panel} />
                <AutomationPreferencesSection {...panel} />
              </>
            ) : (
              <Skeleton className="h-40" />
            )}
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

export type AutomationSection =
  "inbox" | "rules" | "anilist" | "discover" | "history" | "preferences";
