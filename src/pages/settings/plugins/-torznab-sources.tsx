"use no memo";

import { Form, getDeepError, reset, useField, useForm } from "@formisch/react";
import { useMutation, useQuery } from "@teyik0/furin/client";

import { torznabSourceSchema } from "../../../api/modules/plugins/model";
import type { Plugins } from "../../../api/modules/plugins/service";
import { Alert, AlertDescription } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
  FieldTitle,
} from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { Switch } from "../../../components/ui/switch";
import type { AsyncAction } from "../../../hooks/use-async-action";
import { useAsyncAction } from "../../../hooks/use-async-action";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";

type TorznabSource = ReturnType<Plugins["Service"]["torznabSources"]>[number];

export function TorznabSources() {
  const { data, error } = useQuery(api.plugins.torznab.get.live());
  return (
    <FieldSet>
      <FieldLegend>Torznab indexers</FieldLegend>
      <FieldDescription>
        Connect Prowlarr, Jackett or any Torznab indexer, then select it in search or automation
        preferences. Tofu searches the whole indexer, by season and episode when it supports them,
        and reads the first page of results in every category. API keys stay on this server.
      </FieldDescription>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>
            {errorMessage(error, "Unable to load Torznab indexers")}
          </AlertDescription>
        </Alert>
      ) : null}
      <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border *:gap-4 *:rounded-none *:border-0 *:px-5 *:py-[22px] max-[760px]:*:px-4 max-[760px]:*:py-[18px] [&>*+*]:border-t">
        {data?.map((source) => (
          <TorznabSourceEditor
            key={`${source.id}:${source.url}:${source.enabled}:${source.hasApiKey}`}
            source={source}
          />
        ))}
        <TorznabSourceEditor />
      </FieldGroup>
    </FieldSet>
  );
}

function TorznabSourceEditor({ source }: { source?: TorznabSource }) {
  const form = useForm({
    initialInput: {
      apiKey: "",
      enabled: source?.enabled ?? true,
      name: source?.name ?? "",
      url: source?.url ?? "",
    },
    schema: torznabSourceSchema,
  });
  const nameField = useField(form, { path: ["name"] });
  const urlField = useField(form, { path: ["url"] });
  const apiKeyField = useField(form, { path: ["apiKey"] });
  const enabledField = useField(form, { path: ["enabled"] });
  const {
    action,
    run,
    busy,
    error: serverError,
  } = useAsyncAction("Unable to connect to the indexer");
  const error = serverError ?? getDeepError(form) ?? source?.error;
  const create = useMutation(api.plugins.torznab.post);
  const update = useMutation(api.plugins.torznab({ id: source?.id ?? "" }).put);
  const prefix = source?.id ?? "new-torznab";
  return (
    <Form
      aria-busy={busy}
      aria-label={source ? `Edit ${source.name}` : "Add Torznab indexer"}
      className="border-border [&>p]:text-muted-foreground flex min-w-0 flex-col gap-3.5 rounded-[12px] border p-[18px] [&>p]:text-[12px] [&>p]:leading-[1.6] [&>p]:wrap-anywhere"
      of={form}
      onSubmit={async (input) => {
        await run(async () => {
          if (source) {
            await update.mutateAsync(input);
          } else {
            await create.mutateAsync(input);
            reset(form, {
              initialInput: { apiKey: "", enabled: input.enabled, name: "", url: "" },
            });
          }
        });
      }}
    >
      <FieldGroup>
        <Field data-disabled={busy} orientation="horizontal">
          <FieldContent>
            {source ? (
              <FieldLabel htmlFor={`${prefix}-enabled`}>{source.name}</FieldLabel>
            ) : (
              <FieldTitle>New Torznab indexer</FieldTitle>
            )}
            <FieldDescription>
              {source
                ? "Disable to stop searches and automatic downloads from this indexer."
                : "Tofu checks the address and the API key before saving."}
            </FieldDescription>
          </FieldContent>
          {source ? (
            <Switch
              checked={enabledField.input ?? true}
              disabled={busy}
              id={`${prefix}-enabled`}
              name={enabledField.props.name}
              onBlur={enabledField.props.onBlur}
              onCheckedChange={enabledField.onChange}
            />
          ) : null}
        </Field>
        <Field data-disabled={busy} data-invalid={Boolean(nameField.errors)}>
          <FieldLabel htmlFor={`${prefix}-name`}>Name</FieldLabel>
          <Input
            {...nameField.props}
            aria-invalid={Boolean(nameField.errors)}
            disabled={busy}
            id={`${prefix}-name`}
            maxLength={80}
            placeholder="Prowlarr — My indexer"
            required
            value={nameField.input ?? ""}
          />
        </Field>
        <Field data-disabled={busy} data-invalid={Boolean(urlField.errors)}>
          <FieldLabel htmlFor={`${prefix}-url`}>Torznab address</FieldLabel>
          <Input
            {...urlField.props}
            aria-invalid={Boolean(urlField.errors)}
            autoComplete="off"
            disabled={busy}
            id={`${prefix}-url`}
            maxLength={4096}
            placeholder="http://localhost:9696/1/api"
            required
            spellCheck={false}
            type="url"
            value={urlField.input ?? ""}
          />
          <FieldDescription>
            Copy it from the indexer&apos;s page in Prowlarr or Jackett. Local network addresses
            work.
          </FieldDescription>
        </Field>
        <Field data-disabled={busy} data-invalid={Boolean(apiKeyField.errors)}>
          <FieldLabel htmlFor={`${prefix}-api-key`}>API key</FieldLabel>
          <Input
            {...apiKeyField.props}
            aria-invalid={Boolean(apiKeyField.errors)}
            autoComplete="off"
            disabled={busy}
            id={`${prefix}-api-key`}
            maxLength={4096}
            placeholder={source?.hasApiKey ? "Saved. Type a new key to replace it." : undefined}
            spellCheck={false}
            type="password"
            value={apiKeyField.input ?? ""}
          />
        </Field>
      </FieldGroup>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-center gap-2.5">
        <Button
          disabled={busy || !nameField.input?.trim() || !urlField.input?.trim()}
          size="sm"
          type="submit"
        >
          {source ? "Save indexer" : "Add indexer"}
        </Button>
        {source ? <IndexerActions action={action} busy={busy} id={source.id} /> : null}
      </div>
    </Form>
  );
}

function IndexerActions({ action, busy, id }: { action: AsyncAction; busy: boolean; id: string }) {
  const remove = useMutation(api.plugins.torznab({ id }).delete);
  const test = useMutation(api.plugins({ id }).test.post);
  return (
    <>
      <Button
        disabled={busy}
        onClick={() => action(() => test.mutateAsync())}
        size="sm"
        type="button"
        variant="outline"
      >
        Check connection
      </Button>
      <Button
        disabled={busy}
        onClick={() => action(() => remove.mutateAsync())}
        size="sm"
        type="button"
        variant="outline"
      >
        Remove indexer
      </Button>
    </>
  );
}
