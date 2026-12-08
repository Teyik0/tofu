import { useState } from "react";

import type { AniListState } from "../../api/modules/anilist/helpers/types";
import type { AutomationState } from "../../api/modules/automation/model";
import type { LiveState } from "../../api/modules/torrents/helpers/projection";
import { AniListPanel } from "../../components/anilist/panel";
import { OptionSelect } from "../../components/option-select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../components/ui/dialog";
import { Field, FieldLabel } from "../../components/ui/field";
import { useAsyncAction } from "../../hooks/use-async-action";
import { useRefresh } from "../../lib/navigation";
import { ErrorAlert } from "./-list-editor";
export function LibrarySettings({
  state,
  automationState,
  dashboard,
  close,
}: {
  state: AniListState;
  automationState: AutomationState;
  dashboard: LiveState;
  close: () => void;
}) {
  const refresh = useRefresh();
  const { busy, error, action } = useAsyncAction("Unable to update AniList");
  const [target, setTarget] = useState("default");
  const plugin = automationState.plugins.find((item) => item.id === "anilist");
  return (
    <Dialog onOpenChange={(open) => open || close()} open>
      <DialogContent className="max-h-[88vh] w-[min(860px,calc(100vw-32px))] max-w-[860px] overflow-y-auto p-7 sm:max-w-[860px]">
        <DialogHeader>
          <DialogTitle>AniList settings</DialogTitle>
          <DialogDescription>
            Connect your account and set default tracking preferences. Each anime can override them.
          </DialogDescription>
        </DialogHeader>
        <ErrorAlert message={error} />
        <AniListPanel
          action={action}
          automations={automationState.automations}
          busy={busy}
          destinationField={
            <Field>
              <FieldLabel htmlFor="anime-default-destination">Default destination</FieldLabel>
              <OptionSelect
                disabled={busy}
                id="anime-default-destination"
                onValueChange={setTarget}
                options={(dashboard.host?.destinations ?? []).map((destination) => ({
                  label: destination.name,
                  value: destination.id,
                }))}
                value={target}
              />
            </Field>
          }
          destinations={dashboard.host?.destinations ?? []}
          key={target}
          plugin={plugin}
          preferences={automationState.preferences}
          reload={refresh}
          sources={automationState.plugins.filter((source) => source.id !== "anilist")}
          state={state}
          target={target}
        />
      </DialogContent>
    </Dialog>
  );
}
