import { useMutation } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import { PlugIcon } from "lucide-react";

import type { PluginState } from "../../api/modules/plugins/model";
import { isCredentialPlugin } from "../../api/modules/plugins/model";
import { Button } from "../../components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../../components/ui/empty";
import { useAsyncAction } from "../../hooks/use-async-action";
import { usePluginForms } from "../../hooks/use-plugin-forms";
import { api } from "../../lib/client";
import { sessionAtom } from "../../state/workspace";
import { PluginCard } from "../settings/plugins/-plugin-card";
import { ErrorAlert } from "./-list-editor";

export function EpisodePluginSetup({
  plugins,
  hasSources,
}: {
  plugins: PluginState[];
  hasSources: boolean;
}) {
  const session = useAtomValue(sessionAtom);
  const forms = usePluginForms(plugins);
  const configure = useMutation((id: string) => api.plugins({ id }).put({ enabled: true }));
  const { action, busy, error } = useAsyncAction("Unable to enable this plugin");
  const anilist = plugins.find((plugin) => plugin.id === "anilist");
  const suggested = plugins.filter(
    (plugin) => !plugin.enabled && (hasSources ? plugin.id === "anilist" : plugin.source),
  );
  if (hasSources && anilist?.enabled) {
    return null;
  }
  return (
    <Empty className="border-border flex-none items-stretch border border-solid p-5 text-left">
      <EmptyHeader className="max-w-none items-start">
        <EmptyTitle>
          {hasSources ? "Enable AniList tracking" : "Find releases for this anime"}
        </EmptyTitle>
        <EmptyDescription>
          {hasSources
            ? "Enable AniList to sync your lists and customize automation for tracked anime."
            : "Enable a download source below. Tofu will search for releases automatically, without leaving this window."}
        </EmptyDescription>
      </EmptyHeader>
      {session?.capabilities.administer ? (
        <>
          <div className="flex flex-col gap-3">
            {suggested
              .filter((plugin) => !isCredentialPlugin(plugin.id) || plugin.hasApiKey)
              .map((plugin) => (
                <article
                  className="flex items-center justify-between gap-5 max-[520px]:flex-col max-[520px]:items-stretch max-[520px]:gap-2"
                  key={plugin.id}
                >
                  <div>
                    <strong className="text-[13px] !font-medium">{plugin.name}</strong>
                    <p className="text-muted-foreground !mt-1 text-[12px]">{plugin.description}</p>
                  </div>
                  <Button
                    className="shrink-0"
                    disabled={busy}
                    onClick={() =>
                      action(async () => {
                        await configure.mutateAsync(plugin.id);
                      })
                    }
                    size="sm"
                    type="button"
                    variant={plugin.id === "anilist" ? "outline" : "default"}
                  >
                    <PlugIcon data-icon="inline-start" />
                    Enable {plugin.name}
                  </Button>
                </article>
              ))}
          </div>
          {suggested.map((plugin) =>
            isCredentialPlugin(plugin.id) && !plugin.hasApiKey ? (
              <details className="border-border border-t pt-4 [&>article]:mt-4" key={plugin.id}>
                <summary className="text-muted-foreground cursor-pointer text-[12px]">
                  Set up {plugin.name} with an API key
                </summary>
                <PluginCard
                  desktop={session.capabilities.hostNative}
                  form={forms[plugin.id]}
                  plugin={plugin}
                />
              </details>
            ) : null,
          )}
        </>
      ) : (
        <EmptyDescription>Ask this server's administrator to enable a plugin.</EmptyDescription>
      )}
      <ErrorAlert message={error} variant="destructive" />
    </Empty>
  );
}
