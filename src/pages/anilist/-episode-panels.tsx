import { useMutation } from "@teyik0/furin/client";
import { useSetAtom } from "jotai";
import { LoaderCircleIcon, RefreshCwIcon, SearchIcon, SettingsIcon, ZapIcon } from "lucide-react";
import { useCallback, useState } from "react";

import type { AniListEntry, AniListMedia } from "../../api/modules/anilist/helpers/types";
import type {
  AutomationDraft,
  AutomationRule,
  AutomationState,
} from "../../api/modules/automation/model";
import type { EpisodeSource } from "../../api/modules/linked-libraries/helpers/availability";
import type { LiveState } from "../../api/modules/torrents/helpers/projection";
import { RuleFields } from "../../components/automation/automation-fields";
import { OptionSelect } from "../../components/option-select";
import { Alert, AlertDescription } from "../../components/ui/alert";
import { Button } from "../../components/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../../components/ui/empty";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "../../components/ui/field";
import { Skeleton } from "../../components/ui/skeleton";
import { TabsContent } from "../../components/ui/tabs";
import type { AsyncAction as Action } from "../../hooks/use-async-action";
import { useAsyncAction } from "../../hooks/use-async-action";
import { useAutomationDraftForm } from "../../hooks/use-automation-draft-form";
import { api } from "../../lib/client";
import { errorMessage } from "../../lib/errors";
import { useRefresh } from "../../lib/navigation";
import { globalSearchOpenAtom } from "../../state/workspace";
import { EpisodePluginSetup } from "./-episode-plugin-setup";
import { EpisodeRow } from "./-episode-row";
import { AniListEditorUnavailable, AniListListEditor, ErrorAlert } from "./-list-editor";
import { filterTrigger, selectMenu } from "./-list-editor-fields";
import type { useAniListEditor } from "./hooks/-use-anilist-editor";
import type { useAniListReleases } from "./hooks/-use-anilist-releases";

const PART_NUMBER = /\bpart\s*(?<part>\d+)/iu;
const syncNote = "text-[11px] text-muted-foreground leading-[1.7]";
const skeletons = [0, 1, 2].map((index) => <Skeleton className="h-20" key={index} />);

const destinationOptionsOf = (dashboard: LiveState) =>
  (dashboard.host?.destinations ?? []).map((destination) => ({
    label: destination.name,
    value: destination.id,
  }));

type EditorModel = ReturnType<typeof useAniListEditor>;
type ReleasesModel = ReturnType<typeof useAniListReleases>;

export function EpisodeListPanel({
  authenticated,
  entry,
  model,
  close,
}: {
  authenticated: boolean;
  entry: AniListMedia | AniListEntry;
  model: EditorModel;
  close: () => void;
}) {
  const { busy, error, action } = useAsyncAction("Unable to update this anime");
  const { editor, reload: reloadEditor } = model;
  return (
    <TabsContent keepMounted value="list">
      <ErrorAlert message={error} />
      {model.loading ? (
        skeletons
      ) : editor && authenticated ? (
        <AniListListEditor
          action={action}
          busy={busy}
          editor={editor}
          media={entry}
          removed={async () => {
            await reloadEditor();
            close();
          }}
          saved={reloadEditor}
        />
      ) : (
        <AniListEditorUnavailable
          authenticated={authenticated}
          error={model.error}
          retry={() => model.retry()}
        />
      )}
    </TabsContent>
  );
}

export function EpisodeDownloadsPanel({
  entry,
  dashboard,
  automation,
  destinationId,
  setDestinationId,
  model,
  episode: selectedEpisode,
  localSources,
  hasSources,
}: {
  episode?: number;
  localSources?: EpisodeSource[];
  entry: AniListMedia | AniListEntry;
  dashboard: LiveState;
  automation: AutomationState;
  destinationId: string;
  setDestinationId: (value: string) => void;
  model: ReleasesModel;
  hasSources: boolean;
}) {
  const { busy, error, action } = useAsyncAction("Unable to update this anime");
  const openSearch = useSetAtom(globalSearchOpenAtom);
  const { result, loading, reload, releaseStatus, numbered } = model;
  const episodes = selectedEpisode === undefined ? model.episodes : [selectedEpisode];
  const packs = selectedEpisode === undefined ? model.packs : [];
  const [remote, setRemote] = useState<
    NonNullable<
      Awaited<ReturnType<(typeof api)["linked-libraries"]["availability"]["post"]>>["data"]
    >
  >([]);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [remoteAttempt, setRemoteAttempt] = useState(0);
  const queryKey = JSON.stringify({
    episodes,
    infoHashes:
      result?.releases.flatMap((release) => (release.infoHash ? [release.infoHash] : [])) ?? [],
    key: `${entry.mediaId}:${remoteAttempt}`,
    ...("progress" in entry ? { mediaId: entry.mediaId } : {}),
    part: Number(entry.title.match(PART_NUMBER)?.groups?.part ?? 1),
    season: result?.search?.season ?? null,
    titles: [entry.title, ...entry.aliases].slice(0, 12),
  });
  // Polling remote library availability. The sync note anchors the lookup in the DOM: reattaching
  // it replaces the in-flight request and stops the poll timer whenever the query changes.
  const findRemote = useCallback(
    (node: HTMLParagraphElement | null) => {
      if (node === null) {
        return;
      }
      let disposed = false;
      let pending = false;
      const controller = new AbortController();
      const load = async () => {
        if (pending) {
          return;
        }
        pending = true;
        try {
          const { data, error: failure } = await api["linked-libraries"].availability.post(
            JSON.parse(queryKey),
            {
              fetch: { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]) },
            },
          );
          if (disposed) {
            return;
          }
          if (failure) {
            setRemoteError(
              errorMessage(failure, "Remote libraries could not be checked. Try again shortly."),
            );
            return;
          }
          setRemote(data);
          setRemoteError(null);
        } catch {
          if (!disposed) {
            setRemoteError("Remote libraries could not be checked. Try again shortly.");
          }
        } finally {
          pending = false;
        }
      };
      void load();
      const timer = setInterval(() => void load(), 60_000);
      return () => {
        disposed = true;
        clearInterval(timer);
        controller.abort();
      };
    },
    [queryKey],
  );
  const listed = "progress" in entry;
  return (
    <TabsContent value="episodes">
      <EpisodePluginSetup hasSources={hasSources} plugins={automation.plugins} />
      <ErrorAlert message={error} />
      {hasSources ? (
        <div className="flex items-end justify-between gap-5 [--panel-shadow:transparent] [--panel:var(--background)]">
          <Field className="max-w-[280px] min-w-0 gap-[10px] [&>label]:text-[13px] [&>label]:font-[650] [&>label]:text-(--text-secondary)">
            <FieldLabel htmlFor="anime-download-destination">Download to</FieldLabel>
            <OptionSelect
              className={filterTrigger}
              contentClassName={selectMenu}
              disabled={busy}
              id="anime-download-destination"
              onValueChange={setDestinationId}
              options={destinationOptionsOf(dashboard)}
              value={destinationId}
            />
          </Field>
          <Button
            disabled={busy || loading}
            onClick={() => {
              reload();
              setRemoteAttempt((value) => value + 1);
            }}
            size="sm"
            variant="outline"
          >
            <RefreshCwIcon
              className={loading ? "motion-safe:animate-spin" : undefined}
              data-icon="inline-start"
            />
            Find releases
          </Button>
        </div>
      ) : null}
      {hasSources && model.error ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>
              {model.error === "Episode mapping unavailable"
                ? "Episode matching is not available yet"
                : "Automatic release search failed"}
            </EmptyTitle>
            <EmptyDescription>
              {model.error === "Episode mapping unavailable"
                ? "The episode provider could not supply usable episode details for this anime. Search your enabled sources by title to choose a release manually."
                : model.error}
            </EmptyDescription>
          </EmptyHeader>
          <Button onClick={() => openSearch({ destinationId, query: entry.title })} type="button">
            <SearchIcon data-icon="inline-start" />
            Search by title
          </Button>
        </Empty>
      ) : null}
      <p className={syncNote} ref={findRemote}>
        {selectedEpisode === undefined
          ? listed
            ? "Mark episodes Completed to sync consecutive progress to AniList. Skipped episodes stay marked in Tofu until you catch up. An authenticated account is required."
            : "Use My list to add this anime to AniList and sync watched episodes or customize its automation. You can download releases here without adding it to a list."
          : `Choose a release for episode ${selectedEpisode}.`}
      </p>
      {loading ? (
        <p className={syncNote} role="status">
          Finding releases…
        </p>
      ) : null}
      {remoteError ? (
        <p className={syncNote} role="status">
          {remoteError}
        </p>
      ) : null}
      {remote
        .filter((item) => !["available", "none"].includes(item.state))
        .map((item) => (
          <p className={syncNote} key={item.link.id}>
            {item.link.name}:{" "}
            {item.state === "offline"
              ? "Offline. Last known files may no longer be available."
              : item.state}
          </p>
        ))}
      {result?.errors.map((item) => (
        <Alert key={item.sourceId}>
          <AlertDescription>
            {item.sourceId}: {item.message}
          </AlertDescription>
        </Alert>
      ))}
      <ErrorAlert message={result?.search?.warning} />
      {episodes.length || packs.length ? (
        <div className="flex flex-col gap-2">
          {episodes.map((episode) => (
            <EpisodeRow
              action={action}
              busy={busy}
              destinationId={destinationId}
              entry={entry}
              episode={episode}
              key={episode}
              localSources={localSources}
              releaseStatus={numbered.has(episode) ? "ready" : releaseStatus}
              releases={numbered.get(episode) ?? []}
              remote={remote}
              torrents={dashboard.torrents}
            />
          ))}
          {packs.map((release) => (
            <EpisodeRow
              action={action}
              busy={busy}
              destinationId={destinationId}
              entry={entry}
              episode={null}
              key={`${release.sourceId}:${release.id}`}
              releaseStatus={releaseStatus}
              releases={[release]}
              remote={remote}
              torrents={dashboard.torrents}
            />
          ))}
        </div>
      ) : loading ? (
        <div aria-hidden="true" className="flex flex-col gap-2">
          {skeletons}
        </div>
      ) : hasSources && !model.error ? (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No episodes found yet</EmptyTitle>
            <EmptyDescription>
              Episode counts and releases appear when AniList and your enabled sources provide them.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : null}
    </TabsContent>
  );
}

export function EpisodeAutomationPanel({
  entry,
  dashboard,
  rule,
  destinationId,
  setDestinationId,
  reload,
  sources,
}: {
  entry: AniListMedia | AniListEntry;
  dashboard: LiveState;
  rule: AutomationRule | undefined;
  destinationId: string;
  setDestinationId: (value: string) => void;
  reload: () => void;
  sources: AutomationState["plugins"];
}) {
  const refresh = useRefresh();
  const saveAutomation = useMutation((body: AutomationDraft) =>
    api.anilist.entries({ mediaId: entry.mediaId }).automation.put(body),
  );
  const runAutomation = useMutation((id: string) => api.automations({ id }).run.post());
  const {
    draft,
    setDraft,
    validatedDraft,
    error: draftError,
  } = useAutomationDraftForm(rule ?? null);
  const { busy, error: serverError, action: run } = useAsyncAction("Unable to update this anime");
  const [notice, setNotice] = useState<string | null>(null);
  const error = draftError ?? serverError;
  const action: Action = (task) => {
    setNotice(null);
    run(task);
  };
  const listed = "progress" in entry;
  return (
    <TabsContent value="automation">
      <ErrorAlert message={error} />
      {notice ? (
        <p className="text-primary text-[12px]" role="status">
          {notice}
        </p>
      ) : null}
      <div className="border-border bg-background [&>svg]:text-primary flex gap-[14px] rounded-[8px] border p-[18px] [&>svg]:size-5">
        <SettingsIcon />
        <div>
          <strong>Preferences for this anime</strong>
          <p className="text-muted-foreground !mt-[7px] text-[12px] leading-[1.7]">
            {rule
              ? "Edit this anime’s rule. Its preferences take precedence over the default tracking template."
              : "Create a rule just for this anime, with your own sources, quality and replacement preferences."}
          </p>
        </div>
      </div>
      {draft ? (
        <FieldGroup>
          <Field>
            <FieldLabel htmlFor="anime-rule-destination">Automation destination</FieldLabel>
            <OptionSelect
              disabled={busy}
              id="anime-rule-destination"
              onValueChange={(value) => {
                setDestinationId(value);
                setDraft({ ...draft, destinationId: value });
              }}
              options={destinationOptionsOf(dashboard)}
              value={draft.destinationId}
            />
            <FieldDescription>The rule downloads into this thread’s folder.</FieldDescription>
          </Field>
          <RuleFields
            draft={draft}
            identity={
              <FieldDescription>
                The anime title and aliases come from AniList. Watched episodes are excluded
                automatically.
              </FieldDescription>
            }
            onChange={setDraft}
            sources={sources}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy || !draft.sources.length}
              onClick={() =>
                action(async () => {
                  const validated = await validatedDraft();
                  if (!validated) {
                    return;
                  }
                  const saved = await saveAutomation.mutateAsync(validated);
                  if (!(saved && "id" in saved)) {
                    return;
                  }
                  setDraft(saved);
                  setNotice("Automation saved for this anime.");
                })
              }
            >
              {busy ? (
                <LoaderCircleIcon data-icon="inline-start" />
              ) : (
                <ZapIcon data-icon="inline-start" />
              )}
              Save anime automation
            </Button>
            {rule ? (
              <Button
                disabled={busy || !rule.enabled}
                onClick={() =>
                  action(async () => {
                    await runAutomation.mutateAsync(rule.id);
                    await refresh();
                    await reload();
                    setNotice("Automation checked for new releases.");
                  })
                }
                variant="outline"
              >
                Run now
              </Button>
            ) : null}
          </div>
        </FieldGroup>
      ) : (
        <Button
          disabled={busy || !listed}
          onClick={() =>
            action(async () => {
              if (!listed) {
                return;
              }
              const { data: template, error: failure } = await api.automations.interpret.post({
                destinationId,
                query: `Download "${entry.title}". Prefer 1080p then 720p.`,
              });
              if (failure) {
                throw failure;
              }
              setDraft({
                ...template,
                afterEpisode: entry.progress,
                aliases: entry.aliases,
                includeExisting: true,
                title: entry.title,
              });
            })
          }
        >
          <ZapIcon data-icon="inline-start" />
          Customize automation
        </Button>
      )}
    </TabsContent>
  );
}
