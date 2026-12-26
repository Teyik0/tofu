import { Form, getDeepError, handleSubmit, useField } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { useRouter } from "@teyik0/furin/link";
import { ExternalLinkIcon, LoaderCircleIcon } from "lucide-react";
import { useRef, useState } from "react";

import type { PluginConfiguration, PluginState } from "../../../api/modules/plugins/model";
import { isCredentialPlugin, pluginCredentialPages } from "../../../api/modules/plugins/model";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Badge } from "../../../components/ui/badge";
import { Button, buttonVariants } from "../../../components/ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";
import type { PluginForm } from "../../../lib/plugin-forms";
import { confirmPluginConfiguration } from "../../../lib/plugin-forms";

type PluginCommand = { type: "configure"; configuration: PluginConfiguration } | { type: "test" };

export function PluginCard({
  plugin,
  form,
  desktop,
}: {
  plugin: PluginState;
  form: PluginForm;
  desktop: boolean;
}) {
  const router = useRouter();
  const configure = useMutation(api.plugins({ id: plugin.id }).put);
  const connect = useMutation(api.plugins({ id: plugin.id }).connect.post);
  const openCredentials = useMutation(api.plugins({ id: plugin.id }).credentials.open.post);
  const testConnection = useMutation(api.plugins({ id: plugin.id }).test.post);
  const keyField = useField(form, { path: ["apiKey"] });
  const limitField = useField(form, { path: ["dailyLimit"] });
  const key = keyField.input ?? "";
  const limit = limitField.input ?? String(plugin.dailyLimit);
  const keyInput = useRef<HTMLInputElement>(null);
  const credentialPage = isCredentialPlugin(plugin.id) ? pluginCredentialPages[plugin.id] : null;
  const keyed = credentialPage !== null;
  const errorId = `plugin-error-${plugin.id}`;
  const formId = `plugin-form-${plugin.id}`;
  const [feedback, setFeedback] = useState({ error: null as string | null, keyRequired: false });
  const [isPending, setPending] = useState(false);
  const [isValidating, setValidating] = useState(false);
  const [isOpening, setOpening] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [rejectedKey, setRejectedKey] = useState<string | null>(null);
  const busy = isPending || form.isSubmitting;
  const run = async (command: PluginCommand) => {
    setPending(true);
    setFeedback({ error: null, keyRequired: false });
    setNotice(null);
    setRejectedKey(null);
    if (
      command.type === "configure" &&
      command.configuration.enabled &&
      keyed &&
      !plugin.hasApiKey &&
      !command.configuration.apiKey
    ) {
      keyInput.current?.focus();
      setPending(false);
      setFeedback({
        error: `Add your ${plugin.name} API key before enabling this plugin.`,
        keyRequired: true,
      });
      return;
    }
    try {
      if (command.type === "test") {
        await testConnection.mutateAsync();
      } else {
        const { configuration } = command;
        if (keyed && configuration.apiKey?.trim()) {
          setValidating(true);
          await connect.mutateAsync(configuration);
          setNotice("API key verified and saved.");
        } else {
          // The server invalidates the plugins layout, which reloads the browser's plugin state.
          await configure.mutateAsync(configuration);
        }
        confirmPluginConfiguration(form, {
          apiKey: configuration.apiKey,
          dailyLimit: configuration.dailyLimit ?? plugin.dailyLimit,
        });
      }
      setFeedback({ error: null, keyRequired: false });
    } catch (cause) {
      if (command.type === "configure" && keyed && command.configuration.apiKey?.trim()) {
        setRejectedKey(command.configuration.apiKey.trim());
        keyInput.current?.focus();
      }
      setFeedback({ error: errorMessage(cause, "Unable to update plugin"), keyRequired: false });
    } finally {
      setPending(false);
      setValidating(false);
    }
  };
  const keyRequired = feedback.keyRequired && !plugin.hasApiKey && !key.trim();
  const keyInvalid = keyRequired || rejectedKey === key.trim() || Boolean(keyField.errors);
  const error =
    getDeepError(form) ?? (busy || (feedback.keyRequired && !keyRequired) ? null : feedback.error);
  const configurePlugin = async (
    configuration: { apiKey: string; dailyLimit: number },
    enabled: boolean,
  ) => {
    await run({
      configuration: {
        enabled,
        ...(configuration.apiKey.trim() ? { apiKey: configuration.apiKey.trim() } : {}),
        dailyLimit: configuration.dailyLimit,
      },
      type: "configure",
    });
  };
  const dirty = key.trim() !== "" || limit !== String(plugin.dailyLimit);
  return (
    <article
      aria-busy={busy}
      aria-label={plugin.name}
      className="plugin-card border-border [&>p]:text-muted-foreground flex min-w-0 flex-col gap-3.5 rounded-[12px] border p-[18px] [&>p]:text-[12px] [&>p]:leading-[1.6] [&>p]:wrap-anywhere"
    >
      <Field orientation="horizontal">
        <FieldContent>
          <div className="mb-1 flex flex-wrap items-center gap-2.5">
            <FieldLabel htmlFor={`plugin-${plugin.id}`}>{plugin.name}</FieldLabel>
            <Badge variant={plugin.enabled ? "secondary" : "outline"}>
              {plugin.enabled ? "Enabled" : "Disabled"}
            </Badge>
          </div>
          <FieldDescription>{plugin.description}</FieldDescription>
        </FieldContent>
        <Switch
          aria-describedby={error || plugin.error ? errorId : undefined}
          aria-label={`${plugin.enabled ? "Disable" : "Enable"} ${plugin.name}`}
          checked={plugin.enabled}
          disabled={busy}
          id={`plugin-${plugin.id}`}
          onCheckedChange={(enabled) => {
            if (!enabled) {
              void run({ configuration: { enabled: false }, type: "configure" });
              return;
            }
            void handleSubmit(form, (configuration) => configurePlugin(configuration, enabled))();
          }}
        />
      </Field>
      {keyed && (
        <Form
          id={formId}
          of={form}
          onSubmit={(configuration) => configurePlugin(configuration, plugin.enabled)}
        >
          <FieldGroup className="gap-4 rounded-[10px] bg-[color-mix(in_srgb,var(--muted)_45%,transparent)] p-4 [&_[data-slot=field]]:items-center">
            <Field
              className="[&>input]:w-[260px] [&>input]:shrink-0 max-[760px]:[&>input]:w-full"
              data-invalid={keyInvalid || undefined}
              orientation="responsive"
            >
              <FieldContent>
                <FieldLabel htmlFor={`key-${plugin.id}`}>
                  {plugin.name} API key or Torznab link
                </FieldLabel>
                <FieldDescription>
                  Open {plugin.name} API integrations, then paste your key or the full Torznab link.
                  Tofu extracts the key automatically.
                </FieldDescription>
                <FieldDescription id={`key-help-${plugin.id}`}>
                  {plugin.hasApiKey
                    ? "Your key is saved. Leave this field empty to keep it."
                    : "Validate and save once. Your key stays on the machine running Tofu."}
                </FieldDescription>
              </FieldContent>
              <Input
                {...keyField.props}
                aria-describedby={`key-help-${plugin.id}${keyInvalid ? ` ${errorId}` : ""}`}
                aria-invalid={keyInvalid || undefined}
                autoComplete="off"
                id={`key-${plugin.id}`}
                onChange={(event) => keyField.onChange(event.target.value)}
                placeholder={
                  plugin.hasApiKey ? "Saved · type to replace" : "API key or Torznab link"
                }
                ref={(element) => {
                  keyInput.current = element;
                  keyField.props.ref(element);
                }}
                type="password"
                value={key}
              />
            </Field>
          </FieldGroup>
        </Form>
      )}
      {plugin.id === "anilist" && (
        <FieldDescription>
          Connect your account from the AniList page. No API key is required.
        </FieldDescription>
      )}
      {(error !== null || plugin.error !== null) && (
        <Alert id={errorId} variant="destructive">
          <AlertDescription>{error ?? plugin.error}</AlertDescription>
        </Alert>
      )}
      {notice !== null && (
        <p className="text-muted-foreground text-[12px] leading-normal" role="status">
          {notice}
        </p>
      )}
      {(plugin.enabled || keyed || plugin.id === "anilist") && (
        <div className="flex flex-wrap items-center gap-2.5">
          {credentialPage !== null && (
            <a
              aria-disabled={isOpening || undefined}
              className={buttonVariants({ size: "sm", variant: "outline" })}
              href={credentialPage}
              onClick={async (event) => {
                if (!desktop) {
                  return;
                }
                event.preventDefault();
                if (isOpening) {
                  return;
                }
                setOpening(true);
                try {
                  await openCredentials.mutateAsync();
                } catch {
                  setFeedback({
                    error: "Unable to open the API key page in your browser",
                    keyRequired: false,
                  });
                } finally {
                  setOpening(false);
                }
              }}
              rel="noopener noreferrer"
              target="_blank"
            >
              <ExternalLinkIcon data-icon="inline-start" />
              Open {plugin.name} API integrations
            </a>
          )}
          {plugin.enabled && plugin.id !== "transmission" ? (
            <Button
              disabled={busy}
              onClick={() => void run({ type: "test" })}
              size="sm"
              variant="outline"
            >
              Test connection
            </Button>
          ) : null}
          {plugin.id === "anilist" && (
            <Button
              onClick={() => {
                void router.navigate({ to: "/anilist" });
              }}
              size="sm"
              variant="outline"
            >
              Open AniList
            </Button>
          )}
          {plugin.id === "transmission" && (
            <Button
              onClick={() => {
                void router.navigate({ to: "/transmission" });
              }}
              size="sm"
              variant="outline"
            >
              Open Transmission
            </Button>
          )}
          {plugin.checkedAt !== null && (
            <span className="text-muted-foreground text-[12px] leading-normal">
              Checked at {new Date(plugin.checkedAt).toLocaleTimeString("en-US")}
            </span>
          )}
          {keyed && (
            <Button
              className="ml-auto min-w-[72px]"
              disabled={busy || !dirty}
              form={formId}
              size="sm"
              type="submit"
            >
              {isValidating ? (
                <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
              ) : null}
              {isValidating ? "Validating…" : key.trim() ? "Validate and save" : "Save"}
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
