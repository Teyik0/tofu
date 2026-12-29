import { defineRoute } from "@teyik0/furin";
import { useRouter } from "@teyik0/furin/link";
import { useAtomValue } from "jotai";
import { RefreshCwIcon } from "lucide-react";
import { startTransition, useActionState, useState } from "react";

import type { AutomationState } from "../../../api/modules/automation/model";
import type { PluginId } from "../../../api/modules/plugins/model";
import { AccessRequired, SettingsSkeleton } from "../../../components/access-required";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { FieldGroup, FieldLegend, FieldSet } from "../../../components/ui/field";
import { useMountedLoad } from "../../../hooks/use-mounted-load";
import { usePluginForms } from "../../../hooks/use-plugin-forms";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import { isSupersededNavigation } from "../../../lib/navigation";
import type { PluginForms } from "../../../lib/plugin-forms";
import { sessionAtom } from "../../../state/workspace";
import { PluginCard } from "./-plugin-card";
import { RssSources } from "./-rss-sources";
import { TorznabSources } from "./-torznab-sources";
import { TransmissionServers } from "./-transmission";

export const route = defineRoute("/settings/plugins/")
  .config({ mode: "ssr" })
  .loader(() => ({ requestedAt: Date.now() }))
  .head(() => ({ meta: [{ title: "Plugins — Tofu" }] }))
  .page(({ requestedAt }) => {
    const router = useRouter();
    const session = useAtomValue(sessionAtom);
    const administer = session?.capabilities.administer === true;
    const desktop = session?.capabilities.hostNative === true;
    const [loaded, setLoaded] = useState<{ state: AutomationState } | { error: string } | null>(
      null,
    );
    // The loader epoch invalidates privileged browser reads after a successful route refresh.
    const loadPlugins = useMountedLoad<HTMLDivElement>(
      [administer, requestedAt],
      async (signal) => {
        if (!administer) {
          return;
        }
        const { data, error } = await api.automation.get();
        if (!signal.aborted) {
          setLoaded(
            error ? { error: errorMessage(error, "Unable to load plugins") } : { state: data },
          );
        }
      },
    );

    const [refreshError, refreshAction, isRefreshing] = useActionState<string | null, void>(
      async () => {
        try {
          await router.refresh();
          return null;
        } catch (cause) {
          if (isSupersededNavigation(cause)) {
            return null;
          }
          return errorMessage(cause, "Unable to refresh plugins");
        }
      },
      null,
    );

    let content = <SettingsSkeleton label="Loading plugins" />;
    if (session && !administer) {
      content = (
        <AccessRequired
          description={`Plugins and their credentials belong to ${session.server.name} and are managed by its administrators.`}
          title="Administration access required"
        />
      );
    } else if (loaded && "error" in loaded) {
      content = (
        <Alert variant="destructive">
          <AlertDescription>{loaded.error}</AlertDescription>
        </Alert>
      );
    } else if (loaded) {
      content = <PluginSections desktop={desktop} state={loaded.state} />;
    }
    // The ref callback only runs while an element renders, so this anchor always renders.
    return (
      <div ref={loadPlugins} style={{ display: "contents" }}>
        {administer ? (
          <Button
            className="-mt-4 self-end"
            disabled={isRefreshing}
            onClick={() => startTransition(() => refreshAction())}
            size="sm"
            variant="ghost"
          >
            <RefreshCwIcon
              className={isRefreshing ? "animate-spin" : undefined}
              data-icon="inline-start"
            />
            Refresh
          </Button>
        ) : null}
        {refreshError ? (
          <Alert>
            <AlertDescription>{refreshError}</AlertDescription>
          </Alert>
        ) : null}
        {content}
      </div>
    );
  });

function PluginSections({ desktop, state }: { desktop: boolean; state: AutomationState }) {
  const forms: PluginForms = usePluginForms(state.plugins);
  const group = (title: string, ids: readonly PluginId[]) => (
    <FieldSet>
      <FieldLegend>{title}</FieldLegend>
      <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border *:gap-4! *:rounded-none! *:border-0! *:px-5! *:py-[22px]! max-[760px]:*:px-4! max-[760px]:*:py-[18px]! [&>*+*]:border-t!">
        {state.plugins
          .filter((plugin) => ids.includes(plugin.id))
          .map((plugin) => {
            const form = forms[plugin.id];
            return form ? (
              <PluginCard desktop={desktop} form={form} key={plugin.id} plugin={plugin} />
            ) : null;
          })}
      </FieldGroup>
    </FieldSet>
  );
  return (
    <>
      {group("Torrent sources", ["nyaa", "tsundere", "c411", "v3x"])}
      <TorznabSources />
      <RssSources />
      {group("Account integrations", ["anilist"])}
      {group("Torrent clients", ["transmission"])}
      {state.plugins.some((plugin) => plugin.id === "transmission" && plugin.enabled) ? (
        <TransmissionServers />
      ) : null}
    </>
  );
}
