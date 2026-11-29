import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { LoaderCircleIcon, PlusIcon, SearchIcon } from "lucide-react";
import { useState } from "react";
import * as v from "valibot";

import type { DiscoveryResult } from "../../api/modules/discovery/model";
import { discoverySchema } from "../../api/modules/discovery/model";
import type { PluginState, SourcePluginId } from "../../api/modules/plugins/model";
import type { AsyncAction } from "../../hooks/use-async-action";
import { useAsyncAction } from "../../hooks/use-async-action";
import { api } from "../../lib/client";
import { useRefresh } from "../../lib/navigation";
import { playSoundCue } from "../../lib/sound-cues";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Field, FieldLabel } from "../ui/field";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { ReleaseLine } from "./automation-inbox";
import type { AutomationPanelProps } from "./automation-section";
import { AutomationSectionPanel, QuietEmpty, SectionHeading } from "./automation-section";

export function AutomationDiscovery({ state, dashboard, target, onTarget }: AutomationPanelProps) {
  const refresh = useRefresh();
  const addRelease = useMutation(api.discover.add.post);
  const [discovery, setDiscovery] = useState<DiscoveryResult | null>(null);
  const searchForm = useForm({
    initialInput: { excludedSources: [], query: "" },
    schema: v.object({
      excludedSources: v.array(v.string()),
      query: discoverySchema.entries.query,
    }),
  });
  const searchField = useField(searchForm, { path: ["query"] });
  const search = searchField.input ?? "";
  const excludedSourcesField = useField(searchForm, { path: ["excludedSources"] });
  const excludedSources = excludedSourcesField.input ?? [];
  const excludedSourceIds = new Set(excludedSources);
  const [notice, setNotice] = useState<string | null>(null);
  const { busy, error: serverError, action: run } = useAsyncAction("An error occurred");
  const error = serverError ?? getDeepError(searchForm);
  const action: AsyncAction = (task) => {
    setNotice(null);
    run(task);
  };
  const destination = dashboard.destinations.find((item) => item.id === target);
  const sourceNames = Object.fromEntries(state.plugins.map((plugin) => [plugin.id, plugin.name]));
  const activeSources = state.plugins.filter(
    (plugin): plugin is PluginState & { id: SourcePluginId } =>
      plugin.enabled && plugin.id !== "anilist",
  );
  const selectedSources = activeSources.filter((plugin) => !excludedSourceIds.has(plugin.id));
  return (
    <AutomationSectionPanel
      error={error}
      notice={notice}
      thread={{
        dashboard,
        disabled: busy,
        onChange: (value) => {
          setDiscovery(null);
          onTarget(value);
        },
        target,
      }}
      value="discover"
    >
      <div className="flex min-w-0 flex-col gap-4">
        <SectionHeading
          description={`Search once across your sources and add a release to ${destination?.name ?? "this thread"}.`}
          title="Discover"
        />
        <Form
          className="flex flex-col gap-2.5"
          of={searchForm}
          onSubmit={(input) => {
            action(async () => {
              const discovered = await api.discover.post({
                query: input.query,
                sources: activeSources
                  .filter((plugin) => !input.excludedSources.includes(plugin.id))
                  .map((plugin) => plugin.id),
              });
              if (discovered.error) {
                throw discovered.error;
              }
              setDiscovery(discovered.data);
            });
          }}
        >
          <Field>
            <FieldLabel className="sr-only" htmlFor="feed-search">
              Keyword search across sources
            </FieldLabel>
            <div className="flex gap-2 [&_[data-slot=input-group]]:h-9 [&_[data-slot=input-group]]:flex-1">
              <InputGroup>
                <InputGroupInput
                  disabled={busy || !activeSources.length}
                  {...searchField.props}
                  aria-invalid={Boolean(searchField.errors)}
                  id="feed-search"
                  onChange={(event) => searchField.onChange(event.target.value)}
                  placeholder="A title, keywords…"
                  required
                  value={search}
                />
                <InputGroupAddon align="inline-start">
                  <SearchIcon />
                </InputGroupAddon>
              </InputGroup>
              <Button disabled={busy || !selectedSources.length || !search.trim()} type="submit">
                {busy ? (
                  <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
                ) : null}
                {busy ? "Searching…" : "Search"}
              </Button>
            </div>
          </Field>
          <fieldset
            className="m-0 flex flex-wrap items-center gap-x-5 gap-y-2 border-0 p-0 [&_[data-slot=field]]:w-auto [&_legend]:float-left [&_legend]:mr-1 [&_legend]:text-[12px] [&_legend]:font-semibold [&_legend]:text-(--text-secondary)"
            disabled={busy}
          >
            <legend>Sources</legend>
            {activeSources.length ? (
              <>
                <Field orientation="horizontal">
                  <Checkbox
                    checked={selectedSources.length === activeSources.length}
                    disabled={busy}
                    id="discovery-all-sources"
                    indeterminate={
                      selectedSources.length > 0 && selectedSources.length < activeSources.length
                    }
                    onCheckedChange={(checked) => {
                      excludedSourcesField.onChange(
                        checked === true ? [] : activeSources.map((plugin) => plugin.id),
                      );
                      setDiscovery(null);
                    }}
                  />
                  <FieldLabel htmlFor="discovery-all-sources">All</FieldLabel>
                </Field>
                {activeSources.map((plugin) => (
                  <Field key={plugin.id} orientation="horizontal">
                    <Checkbox
                      checked={!excludedSourceIds.has(plugin.id)}
                      disabled={busy}
                      id={`discovery-source-${plugin.id}`}
                      onCheckedChange={(checked) => {
                        excludedSourcesField.onChange(
                          checked === true
                            ? excludedSources.filter((id) => id !== plugin.id)
                            : [...excludedSources, plugin.id],
                        );
                        setDiscovery(null);
                      }}
                    />
                    <FieldLabel htmlFor={`discovery-source-${plugin.id}`}>{plugin.name}</FieldLabel>
                  </Field>
                ))}
              </>
            ) : (
              <span className="text-muted-foreground text-[12px] leading-normal">
                Enable a source in Plugins to search.
              </span>
            )}
          </fieldset>
          <p className="text-muted-foreground text-[12px] leading-normal">
            Keywords are searched as typed.
          </p>
        </Form>
        {discovery?.search?.warning ? (
          <Alert>
            <AlertDescription>{discovery.search.warning}</AlertDescription>
          </Alert>
        ) : null}
        {discovery?.search?.title ? (
          <div
            aria-live="polite"
            className="[&>span:last-child]:text-muted-foreground flex flex-wrap items-center gap-2 [&>span:last-child]:text-[12px]"
          >
            <strong>{discovery.search.title}</strong>
            {discovery.search.season === null ? null : (
              <Badge variant="secondary">Season {discovery.search.season}</Badge>
            )}
            {discovery.search.episode === null ? null : (
              <Badge variant="secondary">Episode {discovery.search.episode}</Badge>
            )}
            <span>
              {discovery.releases.length} result
              {discovery.releases.length === 1 ? "" : "s"}
            </span>
          </div>
        ) : null}
        {discovery?.errors.map((item) => (
          <Alert key={item.sourceId}>
            <AlertDescription>
              {sourceNames[item.sourceId]}: {item.message}
            </AlertDescription>
          </Alert>
        ))}
        {discovery?.releases.length ? (
          <div className="flex flex-col overflow-hidden rounded-[12px] border border-(--line) [&>:last-child]:border-b-0">
            {discovery.releases.map((release) => (
              <div
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 border-b border-(--line-soft) px-3.5 py-3"
                key={`${release.sourceId}:${release.id}`}
              >
                <ReleaseLine release={release} />
                <Button
                  disabled={busy}
                  onClick={() =>
                    action(async () => {
                      await addRelease.mutateAsync({
                        destinationId: target,
                        id: release.id,
                        paused: false,
                        sourceId: release.sourceId,
                      });
                      playSoundCue("added");
                      await refresh();
                      setNotice(`Added to ${destination?.name ?? "the thread"}.`);
                    })
                  }
                  size="sm"
                  variant="outline"
                >
                  <PlusIcon data-icon="inline-start" />
                  Add
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <QuietEmpty
            description={
              discovery
                ? "Try another title or season, or select more sources."
                : "Search for a series, a season, or a single episode."
            }
            icon={SearchIcon}
            title={discovery ? "No releases found" : "One search, every source"}
          />
        )}
      </div>
    </AutomationSectionPanel>
  );
}
