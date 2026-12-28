import { useMutation, useQuery } from "@teyik0/furin/client";
import * as v from "valibot";

import { pathRowClass, SettingsGroup, SettingsRow } from "../-settings-row";
import type { HostState } from "../../../api/modules/torrents/helpers/projection";
import { completionWebhookSchema } from "../../../api/modules/torrents/model";
import { Button } from "../../../components/ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import { useAsyncAction } from "../../../hooks/use-async-action";
import { useAutosaveField } from "../../../hooks/use-autosave-field";
import type { useSettingsAction } from "../../../hooks/use-settings-action";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";

const addressSchema = v.pipe(
  v.string(),
  v.transform((value) => value.trim() || null),
  completionWebhookSchema.entries.url,
);

export function CompletionSettings({
  disabled,
  hostNative,
  save,
  settings,
}: {
  disabled: boolean;
  hostNative: boolean;
  save: ReturnType<typeof useSettingsAction>["saveSettings"];
  settings: HostState["settings"];
}) {
  const { action, busy, error } = useAsyncAction("Unable to update settings");
  return (
    <SettingsGroup legend="When a download finishes">
      {hostNative ? (
        <SettingsRow
          description="Show a system notification when a new download is complete."
          descriptionId="notify-on-completion-description"
          htmlFor="notify-on-completion"
          label="Desktop notification"
        >
          <Switch
            aria-describedby="notify-on-completion-description"
            checked={settings.notifyOnCompletion}
            disabled={disabled || busy}
            id="notify-on-completion"
            onCheckedChange={(notifyOnCompletion) => action(() => save({ notifyOnCompletion }))}
          />
          <FieldError>{error}</FieldError>
        </SettingsRow>
      ) : null}
      <CompletionWebhook />
    </SettingsGroup>
  );
}

function CompletionWebhook() {
  const { data, error: loadingError } = useQuery(api["completion-webhook"].get.live());
  const save = useMutation(api["completion-webhook"].put);
  const test = useMutation(api["completion-webhook"].test.post);
  const webhook = data && "lastDelivery" in data ? data : undefined;
  const address = useAutosaveField(addressSchema, webhook?.url ?? "", async (url) => {
    const saved = await save.mutateAsync({ url });
    test.reset();
    return saved?.url ?? "";
  });
  const busy = save.isPending || test.isPending;
  const failure = test.error ?? loadingError;
  const error =
    address.error ??
    (failure ? errorMessage(failure, "Unable to reach the webhook") : null) ??
    webhook?.lastDelivery?.error;
  return (
    <Field className={pathRowClass} data-invalid={Boolean(address.field.errors)}>
      <FieldContent>
        <FieldLabel htmlFor="completion-webhook">Webhook</FieldLabel>
        <FieldDescription id="completion-webhook-description">
          Tofu sends a JSON POST request to this address with the torrent&apos;s name, size, tags
          and folder, and retries for about 30 seconds if it fails. A request that is still waiting
          is lost when Tofu closes. Leave empty to turn it off.
        </FieldDescription>
      </FieldContent>
      <div className="flex w-full gap-2">
        <Input
          aria-describedby="completion-webhook-description"
          autoComplete="off"
          disabled={!webhook || busy}
          {...address.field.props}
          aria-invalid={Boolean(address.field.errors)}
          id="completion-webhook"
          onBlur={address.onBlur}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
          placeholder="https://example.org/webhook"
          spellCheck={false}
          value={address.field.input ?? ""}
        />
        <Button
          className="text-foreground"
          disabled={!webhook?.url || busy || Boolean(address.field.errors)}
          onClick={() => test.mutate()}
          type="button"
          variant="outline"
        >
          Send a test
        </Button>
      </div>
      <FieldError>{error}</FieldError>
      {!error && webhook?.lastDelivery ? (
        <FieldDescription role="status">The last request was delivered.</FieldDescription>
      ) : null}
    </Field>
  );
}
