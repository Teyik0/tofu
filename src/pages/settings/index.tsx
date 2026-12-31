import { defineRoute } from "@teyik0/furin";
import { useAtomValue } from "jotai";
import type { ReactNode } from "react";
import { startTransition, useState } from "react";

import type { HostState } from "../../api/modules/torrents/helpers/projection";
import { AccessRequired, SettingsSkeleton } from "../../components/access-required";
import { TelemetrySettings } from "../../components/telemetry";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Switch } from "../../components/ui/switch";
import { useMountedLoad } from "../../hooks/use-mounted-load";
import { useSettingsAction } from "../../hooks/use-settings-action";
import { api } from "../../lib/client";
import { errorMessage } from "../../lib/errors";
import { dashboardAtom, sessionAtom } from "../../state/workspace";
import { SettingsGroup, SettingsRow } from "./-settings-row";

export const route = defineRoute("/settings/")
  .config({ mode: "ssr" })
  // Host instance details are read by the owner's browser, never during server rendering.
  .loader(() => ({ requestedAt: Date.now() }))
  .head(() => ({ meta: [{ title: "General settings — Tofu" }] }))
  .page(({ requestedAt }) => {
    const live = useAtomValue(dashboardAtom);
    const session = useAtomValue(sessionAtom);
    const owner = session?.capabilities.owner === true;
    const hostNative = session?.capabilities.hostNative === true;
    const [instance, setInstance] = useState<{
      data: Awaited<ReturnType<typeof api.instance.get>>["data"];
      error: string | null;
    } | null>(null);
    // The loader epoch invalidates privileged browser reads after a successful route refresh.
    // Only the desktop host exposes its instance; a web workspace has nothing native to read.
    const readInstance = useMountedLoad<HTMLDivElement>(
      [owner, hostNative, requestedAt],
      async (signal) => {
        if (!(owner && hostNative)) {
          return;
        }
        const { data, error } = await api.instance.get();
        if (!signal.aborted) {
          setInstance({
            data,
            error: error ? errorMessage(error, "Unable to read this server") : null,
          });
        }
      },
    );
    let content: ReactNode;
    if (session && !owner) {
      content = (
        <AccessRequired
          description={`Startup, background mode and logs are managed on ${session.server.name} itself. Appearance and your connection are available in this device's settings.`}
          title={`Managed on ${session.server.name}`}
        />
      );
    } else if (instance?.error) {
      content = (
        <Alert variant="destructive">
          <AlertDescription>{instance.error}</AlertDescription>
        </Alert>
      );
    } else if (session && live?.host && (instance?.data || !hostNative)) {
      content = (
        <GeneralSettings
          hostNative={hostNative}
          instance={instance?.data ?? null}
          settings={live.host.settings}
        />
      );
    } else {
      content = <SettingsSkeleton label="Loading general settings" />;
    }
    // The ref callback only runs while an element renders, so the page always renders this
    // layout-transparent anchor that carries the privileged instance read.
    return (
      <div ref={readInstance} style={{ display: "contents" }}>
        {content}
      </div>
    );
  });

function GeneralSettings({
  hostNative,
  instance,
  settings,
}: {
  hostNative: boolean;
  instance: Awaited<ReturnType<typeof api.instance.get>>["data"];
  settings: HostState["settings"];
}) {
  const { dispatchAction, busy, error, feedback } = useSettingsAction();
  return (
    <div aria-busy={busy} className="flex flex-col gap-8">
      <SettingsGroup legend="Behavior">
        {hostNative ? (
          <>
            <SettingsRow
              description={
                instance?.profile === "release"
                  ? "Open .torrent files from your file manager with Tofu. On Linux this also covers magnet links. Your system may ask you to choose Tofu in its default application settings."
                  : "Use the installed release of Tofu to change default applications. Development builds keep your current associations."
              }
              descriptionId="default-torrent-app-description"
              htmlFor="default-torrent-app"
              label="Default .torrent application"
            >
              <Button
                aria-describedby="default-torrent-app-description"
                disabled={busy || instance?.profile !== "release"}
                id="default-torrent-app"
                onClick={() =>
                  startTransition(() => dispatchAction({ type: "default-torrent-app" }))
                }
                variant="outline"
              >
                Set Tofu as default
              </Button>
            </SettingsRow>
            <SettingsRow
              description="Permanently delete the original .torrent file after it is added from your file manager or a watched thread folder. Each thread can override this. Downloaded content is kept. Browser uploads and drag-and-drop imports keep the original file."
              descriptionId="delete-torrent-file-after-add-description"
              htmlFor="delete-torrent-file-after-add"
              label="Delete .torrent file after adding"
            >
              <Switch
                aria-describedby="delete-torrent-file-after-add-description"
                checked={settings.deleteTorrentFileAfterAdd}
                disabled={busy}
                id="delete-torrent-file-after-add"
                onCheckedChange={(deleteTorrentFileAfterAdd) =>
                  startTransition(() =>
                    dispatchAction({ settings: { deleteTorrentFileAfterAdd }, type: "update" }),
                  )
                }
              />
            </SettingsRow>
            <SettingsRow
              description="Keep transfers and automations running when you close the window. Use the Tofu icon in the system tray, or start Tofu again, to reopen it. To stop everything, use Quit Tofu below."
              htmlFor="run-in-background"
              label="Run in background"
            >
              <Switch
                checked={settings.runInBackground}
                disabled={busy}
                id="run-in-background"
                onCheckedChange={(runInBackground) =>
                  startTransition(() =>
                    dispatchAction({ settings: { runInBackground }, type: "update" }),
                  )
                }
              />
            </SettingsRow>
            {settings.runInBackground ? (
              <SettingsRow
                description="Hide the window and keep Tofu running in the system tray."
                label="Background mode"
              >
                <Button
                  disabled={busy}
                  onClick={() => startTransition(() => dispatchAction({ type: "background" }))}
                  variant="outline"
                >
                  Switch to background mode now
                </Button>
              </SettingsRow>
            ) : null}
            <SettingsRow
              description="Stop all transfers and the server, then close Tofu. Your torrents are kept for the next start."
              descriptionId="quit-tofu-description"
              htmlFor="quit-tofu"
              label="Quit"
            >
              <Button
                aria-describedby="quit-tofu-description"
                disabled={busy}
                id="quit-tofu"
                onClick={() => startTransition(() => dispatchAction({ type: "quit" }))}
                variant="outline"
              >
                Quit Tofu
              </Button>
            </SettingsRow>
          </>
        ) : (
          <SettingsRow
            description="Transfers continue on the server when you close this browser tab."
            label="Web workspace"
            orientation={undefined}
          />
        )}
      </SettingsGroup>
      <TelemetrySettings />
      <SettingsGroup legend="Diagnostics">
        <SettingsRow
          description={
            <>
              Local logs help diagnose errors and are kept across restarts.
              {!hostNative && " Logs are stored on the machine hosting Tofu."}
            </>
          }
          descriptionId="open-logs-description"
          htmlFor={hostNative ? "open-logs" : undefined}
          label="Application logs"
        >
          {hostNative ? (
            <Button
              aria-describedby="open-logs-description"
              disabled={busy}
              id="open-logs"
              onClick={() => startTransition(() => dispatchAction({ type: "open-logs" }))}
              variant="outline"
            >
              Open logs folder
            </Button>
          ) : null}
        </SettingsRow>
      </SettingsGroup>
      {error !== null && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {feedback !== null && (
        <p aria-live="polite" className="text-muted-foreground min-h-5 text-[12px]" role="status">
          {feedback}
        </p>
      )}
      <p className="text-muted-foreground -mt-4 px-5 text-[12px]">
        Your transfers and preferences are stored on this machine.
      </p>
    </div>
  );
}
