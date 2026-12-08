import { useField, useForm } from "@formisch/react";
import { useQuery } from "@teyik0/furin/client";
import { BookOpenIcon, ListChecksIcon, ZapIcon } from "lucide-react";
import { useState } from "react";
import * as v from "valibot";

import type { AniListEntry, AniListMedia } from "../../api/modules/anilist/helpers/types";
import type { AutomationState } from "../../api/modules/automation/model";
import type { EpisodeSource } from "../../api/modules/linked-libraries/helpers/availability";
import type { LiveState } from "../../api/modules/torrents/helpers/projection";
import { Dialog, DialogContent } from "../../components/ui/dialog";
import { Tabs, TabsList, TabsTrigger } from "../../components/ui/tabs";
import { api } from "../../lib/client";
import { EpisodeHeader } from "./-episode-header";
import { EpisodeAutomationPanel, EpisodeDownloadsPanel, EpisodeListPanel } from "./-episode-panels";
import { useAniListEditor } from "./hooks/-use-anilist-editor";
import { useAniListReleases } from "./hooks/-use-anilist-releases";

export function AniListEpisodeModal({
  authenticated,
  dashboard,
  entry,
  automation,
  close,
  episode,
  localSources,
}: {
  authenticated: boolean;
  dashboard: LiveState;
  entry: AniListMedia | AniListEntry;
  automation: AutomationState;
  close: () => void;
  episode?: number;
  localSources?: EpisodeSource[];
}) {
  const { data: liveAutomation } = useQuery(api.automation.get.live());
  const currentAutomation = liveAutomation ?? automation;
  const hasSources = currentAutomation.plugins.some(
    (plugin) => plugin.enabled && plugin.id !== "anilist",
  );
  const listed = "progress" in entry;
  const canAutomate =
    listed &&
    hasSources &&
    currentAutomation.plugins.some((plugin) => plugin.id === "anilist" && plugin.enabled);
  const [tab, setTab] = useState<string | number>(episode === undefined ? "list" : "episodes");
  const rule = listed
    ? currentAutomation.automations.find((item) => item.id === entry.automationId)
    : undefined;
  const destinationForm = useForm({
    initialInput: { destinationId: rule?.destinationId ?? "default" },
    schema: v.object({ destinationId: v.string() }),
  });
  const destination = useField(destinationForm, { path: ["destinationId"] });
  const editor = useAniListEditor(authenticated, entry.mediaId);
  const releases = useAniListReleases(entry, hasSources);
  return (
    <Dialog onOpenChange={(open) => open || close()} open>
      <DialogContent
        className="bg-card [&>[data-slot=dialog-close]:hover]:bg-muted [&>[data-slot=dialog-close]]:bg-card [&>[data-slot=dialog-close]]:text-foreground [&_[data-slot=tabs-list]]:bg-card flex max-h-[calc(100dvh-48px)] w-[min(1080px,calc(100vw-48px))] max-w-[min(1080px,calc(100vw-48px))] flex-col gap-0 overflow-hidden p-0 [--anilist-accent-foreground:var(--primary-foreground)] [--anilist-accent:var(--primary)] max-[560px]:max-h-[calc(100dvh-20px)] max-[560px]:w-[calc(100vw-20px)] max-[560px]:max-w-[calc(100vw-20px)] sm:max-w-[min(1080px,calc(100vw-48px))] [&_[data-slot=tabs-content]]:flex [&_[data-slot=tabs-content]]:flex-col [&_[data-slot=tabs-content]]:gap-[18px] [&_[data-slot=tabs-list]]:sticky [&_[data-slot=tabs-list]]:top-0 [&_[data-slot=tabs-list]]:z-[2] [&_[data-slot=tabs-list]]:w-full [&_[data-slot=tabs-list]]:justify-start [&_[data-slot=tabs-list]]:shadow-[inset_0_-1px_var(--border)] [&_[data-slot=tabs-trigger]]:flex-none [&_[data-slot=tabs-trigger]]:px-2.5 [&_[data-slot=tabs]]:gap-6 [&>[data-slot=dialog-close]]:top-3 [&>[data-slot=dialog-close]]:right-3 [&>[data-slot=dialog-close]]:z-[3] [&>[data-slot=dialog-close]]:rounded-full [&>[data-slot=dialog-close]]:[box-shadow:0_2px_10px_var(--panel-shadow)]"
        ref={editor.loadRef}
      >
        <EpisodeHeader
          authenticated={authenticated}
          available={releases.result || releases.available ? releases.available : null}
          entry={entry}
          model={editor}
        />
        <div
          className="flex flex-col gap-4 overflow-auto px-10 pb-8 max-[850px]:px-6"
          ref={releases.searchRef}
        >
          <Tabs
            onValueChange={setTab}
            value={tab === "automation" && !canAutomate ? "episodes" : tab}
          >
            <TabsList variant="line">
              <TabsTrigger value="list">
                <ListChecksIcon />
                My list
              </TabsTrigger>
              <TabsTrigger value="episodes">
                <BookOpenIcon />
                Episodes
              </TabsTrigger>
              {canAutomate ? (
                <TabsTrigger value="automation">
                  <ZapIcon />
                  Automation
                </TabsTrigger>
              ) : null}
            </TabsList>
            <EpisodeListPanel
              authenticated={authenticated}
              close={close}
              entry={entry}
              model={editor}
            />
            <EpisodeDownloadsPanel
              automation={currentAutomation}
              dashboard={dashboard}
              destinationId={destination.input ?? "default"}
              entry={entry}
              episode={episode}
              hasSources={hasSources}
              localSources={localSources}
              model={releases}
              setDestinationId={destination.onChange}
            />
            {canAutomate ? (
              <EpisodeAutomationPanel
                dashboard={dashboard}
                destinationId={destination.input ?? "default"}
                entry={entry}
                reload={releases.reload}
                rule={rule}
                setDestinationId={destination.onChange}
                sources={currentAutomation.plugins.filter((plugin) => plugin.id !== "anilist")}
              />
            ) : null}
          </Tabs>
        </div>
      </DialogContent>
    </Dialog>
  );
}
