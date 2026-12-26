import { useMutation, useQuery } from "@teyik0/furin/client";

import { api } from "../lib/client";
import { errorMessage } from "../lib/errors";
import { SettingsGroup, SettingsRow } from "../pages/settings/-settings-row";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Switch } from "./ui/switch";

export function TelemetrySettings() {
  const { data: live, error: loadingError } = useQuery(api.telemetry.get.live());
  const save = useMutation(api.telemetry.put);
  const telemetry = live && "nextReport" in live ? live : undefined;
  const error = save.error ?? loadingError;
  return (
    <SettingsGroup legend="Privacy">
      <SettingsRow
        description="Send one anonymous report per day with the Tofu version, your system and how often each error occurred. Never torrents, files, searches, trackers or accounts."
        descriptionId="telemetry-description"
        htmlFor="telemetry"
        label="Share anonymous usage data"
      >
        <Switch
          aria-describedby="telemetry-description"
          checked={telemetry?.consent === true}
          disabled={!telemetry || save.isPending}
          id="telemetry"
          onCheckedChange={(enabled) => save.mutate({ enabled })}
        />
      </SettingsRow>
      {telemetry ? (
        <details className="border-border border-t px-5 py-4 text-[12px]">
          <summary className="text-muted-foreground cursor-pointer">
            Preview the next report
          </summary>
          <pre className="mt-3 overflow-x-auto font-mono">
            {JSON.stringify(telemetry.nextReport, null, 2)}
          </pre>
        </details>
      ) : null}
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>
            {errorMessage(error, "Unable to update the usage data setting")}
          </AlertDescription>
        </Alert>
      ) : null}
    </SettingsGroup>
  );
}

export function TelemetryPrompt() {
  const { data: live } = useQuery(api.telemetry.get.live());
  const save = useMutation(api.telemetry.put);
  if (!(live && "consent" in live && live.consent === null)) {
    return null;
  }
  return (
    <section
      aria-labelledby="telemetry-prompt-title"
      className="bg-popover text-popover-foreground border-border fixed right-4 bottom-4 z-40 flex w-[min(360px,calc(100vw-32px))] flex-col gap-3 rounded-[14px] border p-4 shadow-lg"
    >
      <h2 className="text-[14px] font-semibold" id="telemetry-prompt-title">
        Help improve Tofu?
      </h2>
      <p className="text-muted-foreground text-[13px] leading-normal">
        Send one anonymous report per day: version, system and error counts. Never torrents, files
        or searches. Preview it or change your choice in Settings → General.
      </p>
      {save.error ? (
        <p className="text-destructive text-[12px]" role="alert">
          {errorMessage(save.error, "Unable to save your choice")}
        </p>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button
          disabled={save.isPending}
          onClick={() => save.mutate({ enabled: false })}
          variant="outline"
        >
          No thanks
        </Button>
        <Button
          disabled={save.isPending}
          onClick={() => save.mutate({ enabled: true })}
          variant="outline"
        >
          Share usage data
        </Button>
      </div>
    </section>
  );
}
