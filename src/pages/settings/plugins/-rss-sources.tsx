"use no memo";

import { Form, getDeepError, reset, useField, useForm } from "@formisch/react";
import { useMutation, useQuery } from "@teyik0/furin/client";

import { rssSourceSchema } from "../../../api/modules/plugins/model";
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
import { useAsyncAction } from "../../../hooks/use-async-action";
import { api } from "../../../lib/client";
import { errorMessage } from "../../../lib/errors";

type RssSource = ReturnType<Plugins["Service"]["rssSources"]>[number];

export function RssSources() {
  const { data, error } = useQuery(api.plugins.rss.get.live());
  return (
    <FieldSet>
      <FieldLegend>Custom RSS feeds</FieldLegend>
      <FieldDescription>
        Add a torrent RSS feed, then select it in search or automation preferences. Searches filter
        the releases currently in the feed. Use a release name pattern in an automation to filter
        with a regular expression. Feed URLs and download tokens stay on this server.
      </FieldDescription>
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{errorMessage(error, "Unable to load RSS sources")}</AlertDescription>
        </Alert>
      ) : null}
      <FieldGroup className="border-border gap-0 overflow-hidden rounded-[14px] border *:gap-4 *:rounded-none *:border-0 *:px-5 *:py-[22px] max-[760px]:*:px-4 max-[760px]:*:py-[18px] [&>*+*]:border-t">
        {data?.map((source) => (
          <RssSourceEditor key={`${source.id}:${source.url}:${source.enabled}`} source={source} />
        ))}
        <RssSourceEditor />
      </FieldGroup>
    </FieldSet>
  );
}

function RssSourceEditor({ source }: { source?: RssSource }) {
  const form = useForm({
    initialInput: {
      enabled: source?.enabled ?? true,
      name: source?.name ?? "",
      url: source?.url ?? "",
    },
    schema: rssSourceSchema,
  });
  const nameField = useField(form, { path: ["name"] });
  const urlField = useField(form, { path: ["url"] });
  const enabledField = useField(form, { path: ["enabled"] });
  const { action, run, busy, error: serverError } = useAsyncAction("Unable to save the RSS source");
  const error = serverError ?? getDeepError(form);
  const create = useMutation(api.plugins.rss.post);
  const update = useMutation(api.plugins.rss({ id: source?.id ?? "" }).put);
  const remove = useMutation(api.plugins.rss({ id: source?.id ?? "" }).delete);
  const prefix = source?.id ?? "new-rss";
  return (
    <Form
      aria-busy={busy}
      aria-label={source ? `Edit ${source.name}` : "Add RSS feed"}
      className="border-border [&>p]:text-muted-foreground flex min-w-0 flex-col gap-3.5 rounded-[12px] border p-[18px] [&>p]:text-[12px] [&>p]:leading-[1.6] [&>p]:wrap-anywhere"
      of={form}
      onSubmit={async (input) => {
        await run(async () => {
          if (source) {
            await update.mutateAsync(input);
          } else {
            await create.mutateAsync(input);
            reset(form, { initialInput: { enabled: input.enabled, name: "", url: "" } });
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
              <FieldTitle>New RSS feed</FieldTitle>
            )}
            <FieldDescription>
              {source
                ? "Disable to stop searches and automatic downloads from this feed."
                : "HTTP or HTTPS RSS feeds, including Torznab RSS URLs."}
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
            placeholder="My release feed"
            required
            value={nameField.input ?? ""}
          />
        </Field>
        <Field data-disabled={busy} data-invalid={Boolean(urlField.errors)}>
          <FieldLabel htmlFor={`${prefix}-url`}>Feed URL</FieldLabel>
          <Input
            {...urlField.props}
            aria-invalid={Boolean(urlField.errors)}
            autoComplete="off"
            disabled={busy}
            id={`${prefix}-url`}
            maxLength={4096}
            placeholder="https://example.org/releases.rss"
            required
            spellCheck={false}
            type="password"
            value={urlField.input ?? ""}
          />
          <FieldDescription>
            Token parameters in the URL are supported. The address is visible only to
            administrators.
          </FieldDescription>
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
          {source ? "Save feed" : "Add feed"}
        </Button>
        {source ? (
          <Button
            disabled={busy}
            onClick={() =>
              action(async () => {
                await remove.mutateAsync();
              })
            }
            size="sm"
            type="button"
            variant="outline"
          >
            Remove feed
          </Button>
        ) : null}
      </div>
    </Form>
  );
}
