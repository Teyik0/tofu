"use no memo";

import { Form, getDeepError, useField, useForm, validate } from "@formisch/react";
import { useMutation, useQuery } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import {
  CheckIcon,
  ExternalLinkIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import * as v from "valibot";

import type { AniListState, AniListStatus } from "../../api/modules/anilist/helpers/types";
import type { AniListThreadProposal } from "../../api/modules/anilist/model";
import { aniListConfigurationSchema, trackingFormSchema } from "../../api/modules/anilist/model";
import type {
  AutomationDraft,
  AutomationPreferences,
  AutomationRule,
} from "../../api/modules/automation/model";
import type { Destination } from "../../api/modules/destinations/model";
import type { PluginState } from "../../api/modules/plugins/model";
import { useAuthorizationPolling } from "../../hooks/use-authorization-polling";
import { useNow } from "../../hooks/use-now";
import { api } from "../../lib/client";
import { sessionAtom } from "../../state/workspace";
import { ActionTooltip } from "../action-tooltip";
import { PreferenceFields, preferenceSummary } from "../automation/automation-fields";
import { relative } from "../format";
import { OptionSelect } from "../option-select";
import { Alert, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button, buttonVariants } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "../ui/field";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { AniListCover } from "./cover";
import { aniListStatusLabel } from "./status";

const organizationOptions = [
  { label: "One thread per anime", value: "per-anime" },
  { label: "All anime in the selected thread", value: "shared" },
] satisfies { label: string; value: "per-anime" | "shared" }[];
const trackedStatuses = ["CURRENT", "PLANNING"] as const;
const summaryItemClass =
  "rounded-full bg-muted px-[9px] py-[3px] text-(--text-secondary) text-[11.5px]";
const newThread = "new-thread";

type Action = (task: () => Promise<void>) => void;

function Step({
  number,
  title,
  description,
  children,
}: {
  number: number;
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <li className="relative pb-[22px] pl-10 before:absolute before:top-[30px] before:bottom-1 before:left-[13px] before:w-px before:bg-(--line) before:content-[''] last:before:hidden">
      <header className="-ml-10 flex gap-3">
        <b
          aria-hidden="true"
          className="bg-accent text-accent-foreground grid size-[27px] shrink-0 place-items-center rounded-full text-[12px]"
        >
          {number}
        </b>
        <div>
          <h4 className="text-[14px] leading-[27px] font-[650]">{title}</h4>
          <p className="text-muted-foreground text-[12px]">{description}</p>
        </div>
      </header>
      <div className="mt-3 flex flex-col gap-3">{children}</div>
    </li>
  );
}

function AniListConnection({
  state,
  action,
  reload,
  busy,
}: Pick<AniListPanelProps, "state" | "action" | "reload" | "busy">) {
  const session = useAtomValue(sessionAtom);
  const canAuthorize =
    session?.capabilities.hostNative === true || session?.caller.deviceKind === "desktop";
  const connect = useMutation(api.anilist.connect.post);
  const openAuthorization = useMutation(api.anilist.open.post);
  const cancelAuthorization = useMutation(api.anilist.connect.delete);
  const configure = useMutation(api.anilist.put);
  const enablePlugin = useMutation(api.plugins({ id: "anilist" }).put);
  const loadList = useMutation(api.anilist.list.post);
  const accountForm = useForm({
    initialInput: { userName: state.userName },
    schema: v.pick(aniListConfigurationSchema, ["userName"]),
  });
  const userNameField = useField(accountForm, { path: ["userName"] });
  const accountError = getDeepError(accountForm);
  const [authorizationUrl, setAuthorizationUrl] = useState<string | null>(null);
  const pollError = useAuthorizationPolling(state.authorizationPending, reload);
  return (
    <section
      aria-label="AniList account connection"
      className="flex flex-col gap-2.5 rounded-[12px] border border-(--line) bg-(--panel) p-4"
    >
      <div className="flex items-center justify-between gap-3">
        <strong className="text-[13px]">Your AniList account</strong>
        <Badge variant="outline">
          {state.authorizationPending
            ? "Waiting for authorization"
            : (state.connectedUser ?? (state.authenticated ? "Connected" : "Not connected"))}
        </Badge>
      </div>
      <p className="text-muted-foreground text-[12px] leading-[1.5]">
        {canAuthorize
          ? "Sign in to AniList in your browser and authorize Tofu. Your account and lists will connect automatically."
          : "Connect AniList from this server's own Tofu desktop window or a paired Tofu desktop app. In this browser, you can use an existing connection or follow a public account name."}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={busy || state.authorizationPending || !canAuthorize}
          onClick={() =>
            action(async () => {
              setAuthorizationUrl(null);
              const authorization = await connect.mutateAsync();
              if (!(authorization && "url" in authorization)) {
                return;
              }
              const { url } = authorization;
              setAuthorizationUrl(url);
              await reload();
              if (session?.capabilities.hostNative) {
                const result = await openAuthorization.mutateAsync({ url });
                if (result && "url" in result) {
                  setAuthorizationUrl(result.url);
                }
              }
            })
          }
        >
          <ExternalLinkIcon data-icon="inline-start" />
          {state.authenticated ? "Reconnect AniList" : "Connect AniList"}
        </Button>
        {authorizationUrl !== null && state.authorizationPending && (
          <a
            className={buttonVariants({ variant: "outline" })}
            href={authorizationUrl}
            rel="noopener noreferrer"
            target="_blank"
          >
            Authorize in browser
          </a>
        )}
        {state.authorizationPending ? (
          <Button
            disabled={busy}
            onClick={() =>
              action(async () => {
                await cancelAuthorization.mutateAsync();
                setAuthorizationUrl(null);
                await reload();
              })
            }
            variant="outline"
          >
            Cancel connection
          </Button>
        ) : null}
      </div>
      {state.authorizationPending ? (
        <p aria-live="polite" className="text-muted-foreground text-[12px] leading-[1.5]">
          Waiting for AniList authorization in your browser…
        </p>
      ) : null}
      {state.authorizationError || pollError ? (
        <Alert>
          <AlertDescription>{state.authorizationError ?? pollError}</AlertDescription>
        </Alert>
      ) : null}
      {state.authenticated ? null : (
        <details>
          <summary className="text-muted-foreground cursor-pointer text-[12px] [details[open]>&]:mb-3">
            Use a public account name instead
          </summary>
          <Form
            of={accountForm}
            onSubmit={(configuration) =>
              action(async () => {
                await configure.mutateAsync(configuration);
                await enablePlugin.mutateAsync({ enabled: true });
                await loadList.mutateAsync();
                await reload();
              })
            }
          >
            <FieldGroup>
              <Field data-invalid={Boolean(userNameField.errors)}>
                <FieldLabel htmlFor="anilist-username">Public AniList account name</FieldLabel>
                <Input
                  {...userNameField.props}
                  aria-invalid={Boolean(userNameField.errors)}
                  id="anilist-username"
                  onChange={(event) => userNameField.onChange(event.target.value)}
                  placeholder="Your AniList username"
                  value={userNameField.input ?? ""}
                />
                <FieldDescription>
                  Read a public list without connecting. Updating watched episodes requires account
                  authorization.
                </FieldDescription>
              </Field>
              <Button disabled={busy} type="submit" variant="outline">
                Load public list
              </Button>
            </FieldGroup>
            {accountError && (
              <Alert variant="destructive">
                <AlertDescription>{accountError}</AlertDescription>
              </Alert>
            )}
          </Form>
        </details>
      )}
    </section>
  );
}

export interface AniListPanelProps {
  action: Action;
  automations: AutomationRule[];
  busy: boolean;
  destinationField?: ReactNode;
  destinations: Destination[];
  openPreferences?: () => void;
  plugin: PluginState | undefined;
  preferences: AutomationPreferences;
  reload: () => Promise<void>;
  sources: PluginState[];
  state: AniListState;
  target: string;
}

export const AniListPanel = ({
  target,
  destinationField,
  busy,
  action,
  reload,
  preferences,
  sources,
  openPreferences,
  plugin,
  destinations,
  automations,
  state,
}: AniListPanelProps) => {
  const selectEntry = useMutation((mediaId: number, enabled: boolean) =>
    api.anilist.entries({ mediaId }).put({ enabled }),
  );
  const createSubscription = useMutation(api.anilist.subscriptions.post);
  const loadList = useMutation(api.anilist.list.post);
  const syncSubscription = useMutation((id: string) =>
    api.anilist.subscriptions({ id }).sync.post(),
  );
  const toggleSubscription = useMutation((id: string, enabled: boolean) =>
    api.anilist.subscriptions({ id }).put({ enabled }),
  );
  const removeSubscription = useMutation((id: string) =>
    api.anilist.subscriptions({ id }).delete(),
  );
  const trackingForm = useForm({
    initialInput: {
      basePath: destinations.find((destination) => destination.id === target)?.downloadPath ?? "",
      custom: null,
      mode: "per-anime",
      proposals: null,
      statuses: ["CURRENT", "PLANNING"],
    },
    schema: trackingFormSchema,
  });
  const statusesField = useField(trackingForm, { path: ["statuses"] });
  const modeField = useField(trackingForm, { path: ["mode"] });
  const basePathField = useField(trackingForm, { path: ["basePath"] });
  const customField = useField(trackingForm, { path: ["custom"] });
  const proposalsField = useField(trackingForm, { path: ["proposals"] });
  const statuses = (statusesField.input ?? []).filter(
    (status): status is AniListStatus => status !== undefined,
  );
  const mode = modeField.input ?? "per-anime";
  const basePath = basePathField.input ?? "";
  // Both editors always write complete API-shaped values into these fields.
  const custom = customField.input as AutomationPreferences | null;
  const setCustom = customField.onChange;
  const proposals = proposalsField.input as AniListThreadProposal[] | null;
  const setProposals = proposalsField.onChange;
  const [prepared, setPrepared] = useState(false);
  const trackingError = getDeepError(trackingForm);
  const now = useNow(60_000);
  const unprepare = () => {
    setPrepared(false);
    setProposals(null);
  };
  const visible = state.entries.filter((entry) => statuses.includes(entry.status));
  const approved = (mediaId: number) =>
    state.selections.some((selection) => selection.mediaId === mediaId && selection.enabled);
  const selectedCount = visible.filter((entry) => approved(entry.mediaId)).length;
  const formats = custom ?? preferences;
  const template: AutomationDraft = {
    ...formats,
    destinationId: target,
    enabled: true,
    includeExisting: true,
    matchMode: "exact",
    query: `AniList: ${statuses.map(aniListStatusLabel).join(" + ") || "lists"}`,
    season: null,
    title: "Titles from my AniList lists",
  };
  const subscriptions = state.subscriptions.filter(
    (subscription) => subscription.template.destinationId === target,
  );
  const updateProposal = (
    mediaId: number,
    patch: Partial<Omit<AniListThreadProposal, "mediaId">>,
  ) =>
    setProposals(
      (proposals ?? []).map((proposal) =>
        proposal.mediaId === mediaId ? { ...proposal, ...patch } : proposal,
      ),
    );
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-[17px] font-[650] tracking-[-0.01em]">AniList tracking</h3>
          <p className="text-muted-foreground mt-1 max-w-[62ch] text-[12.5px] leading-[1.5]">
            Follow the anime on your AniList lists. Tofu creates one rule per approved title and
            skips episodes you have already watched.
          </p>
        </div>
        <Button disabled={busy} onClick={() => action(reload)} size="sm" variant="ghost">
          <RefreshCwIcon data-icon="inline-start" />
          Refresh
        </Button>
      </div>
      <AniListConnection action={action} busy={busy} reload={reload} state={state} />
      {!plugin?.enabled && (
        <Alert>
          <AlertDescription>
            Enable the AniList plugin to read your lists. Connecting your account enables it
            automatically.
          </AlertDescription>
        </Alert>
      )}
      {Boolean(trackingError) && (
        <Alert variant="destructive">
          <AlertDescription>{trackingError}</AlertDescription>
        </Alert>
      )}
      <ol className="m-0 flex list-none flex-col gap-0 p-0">
        <Step
          description="Your choices stay in Tofu; your AniList list is never modified."
          number={1}
          title="Choose lists and titles"
        >
          <div className="flex flex-wrap items-center gap-x-[18px] gap-y-2.5 [&_[data-slot=field]]:w-auto">
            {trackedStatuses.map((status) => (
              <Field key={status} orientation="horizontal">
                <Checkbox
                  checked={statuses.includes(status)}
                  id={`anilist-${status}`}
                  onCheckedChange={(checked) => {
                    unprepare();
                    statusesField.onChange(
                      checked === true
                        ? [...statuses, status]
                        : statuses.filter((value) => value !== status),
                    );
                  }}
                />
                <FieldLabel htmlFor={`anilist-${status}`}>{aniListStatusLabel(status)}</FieldLabel>
              </Field>
            ))}
            <Button
              disabled={busy || !plugin?.enabled}
              onClick={() =>
                action(async () => {
                  await loadList.mutateAsync();
                  await reload();
                  unprepare();
                })
              }
              size="sm"
              variant="outline"
            >
              <RefreshCwIcon data-icon="inline-start" />
              {state.entries.length ? "Reload lists" : "Load my lists"}
            </Button>
          </div>
          {visible.length ? (
            <>
              <p className="text-muted-foreground text-[12px] leading-[1.5]">
                {selectedCount} of {visible.length} titles approved. New titles on your lists wait
                for your approval here.
              </p>
              <div className="grid max-h-[300px] grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2 overflow-y-auto p-0.5">
                {visible.map((entry) => (
                  <div
                    className="flex min-w-0 items-center gap-2.5 rounded-[10px] border border-(--line) bg-(--panel) py-1.5 pr-2.5 pl-1.5 [transition:border-color_0.15s,background_0.15s] data-[selected=true]:border-[color-mix(in_srgb,var(--primary)_45%,transparent)] data-[selected=true]:bg-(--selection)"
                    data-selected={approved(entry.mediaId)}
                    key={entry.mediaId}
                  >
                    <Label
                      className="min-w-0 flex-1 cursor-pointer gap-2.5 leading-normal font-normal"
                      htmlFor={`anilist-title-${entry.mediaId}`}
                    >
                      <span className="bg-muted text-muted-foreground grid h-12 w-[34px] shrink-0 place-items-center overflow-hidden rounded-[6px] [&_img]:size-full [&_img]:object-cover [&_svg]:size-4">
                        <AniListCover src={entry.coverImage} />
                      </span>
                      <span className="flex min-w-0 flex-col gap-[3px]">
                        <strong
                          className="truncate text-[12.5px] font-semibold"
                          title={entry.title}
                        >
                          {entry.title}
                        </strong>
                        <small className="text-muted-foreground text-[11px]">
                          {aniListStatusLabel(entry.status)} · {entry.progress}/
                          {entry.episodes ?? "?"} watched
                        </small>
                      </span>
                    </Label>
                    <Checkbox
                      checked={approved(entry.mediaId)}
                      disabled={busy}
                      id={`anilist-title-${entry.mediaId}`}
                      onCheckedChange={(checked) =>
                        action(async () => {
                          unprepare();
                          await selectEntry.mutateAsync(entry.mediaId, checked === true);
                          await reload();
                        })
                      }
                    />
                  </div>
                ))}
              </div>
            </>
          ) : (
            <p className="text-muted-foreground text-[12px] leading-[1.5]">
              {state.entries.length
                ? "No titles in the selected lists."
                : "Load your lists to choose which anime Tofu should follow."}
            </p>
          )}
        </Step>
        <Step
          description="Each anime can get its own thread, or share the selected one."
          number={2}
          title="Where to download"
        >
          <div className="grid grid-cols-2 items-start gap-[18px] max-[601px]:grid-cols-[minmax(0,1fr)]">
            {destinationField}
            <Field>
              <FieldLabel htmlFor="anilist-organization">Organization</FieldLabel>
              <OptionSelect
                disabled={busy}
                id="anilist-organization"
                onValueChange={(value) => {
                  unprepare();
                  modeField.onChange(value);
                }}
                options={organizationOptions}
                value={mode}
              />
            </Field>
            {mode === "per-anime" && (
              <Field>
                <FieldLabel htmlFor="anilist-base-path">Root folder</FieldLabel>
                <Input
                  disabled={busy}
                  {...basePathField.props}
                  aria-invalid={Boolean(basePathField.errors)}
                  id="anilist-base-path"
                  onChange={(event) => {
                    basePathField.onChange(event.target.value);
                    unprepare();
                  }}
                  placeholder="/video"
                  value={basePath}
                />
                <FieldDescription>
                  /video → One Piece goes to /video/one-piece. You can rename each one in step 4.
                </FieldDescription>
              </Field>
            )}
          </div>
        </Step>
        <Step
          description="Tracked titles use your general preferences unless you customize them here."
          number={3}
          title="Download preferences"
        >
          <div className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5 text-[12px]">
            <ul className="m-0 flex list-none flex-wrap gap-1.5 p-0">
              {preferenceSummary(formats, sources).map((item) => (
                <li className={summaryItemClass} key={item}>
                  {item}
                </li>
              ))}
              <li className={summaryItemClass}>
                {formats.automatic ? "Downloads automatically" : "Asks before downloading"}
              </li>
            </ul>
            {openPreferences && custom === null ? (
              <Button
                className="h-auto p-0 text-[12px] underline"
                onClick={openPreferences}
                variant="link"
              >
                Edit general preferences
              </Button>
            ) : null}
          </div>
          <Field orientation="horizontal">
            <Checkbox
              checked={custom !== null}
              id="anilist-customize"
              onCheckedChange={(checked) => setCustom(checked === true ? { ...preferences } : null)}
            />
            <FieldLabel htmlFor="anilist-customize">Customize for AniList tracking</FieldLabel>
          </Field>
          {custom !== null && (
            <div className="flex flex-col gap-3.5 [&>section:first-child]:border-t-0 [&>section:first-child]:pt-0">
              <PreferenceFields
                idPrefix="automation"
                onChange={setCustom}
                sources={sources}
                value={custom}
              />
            </div>
          )}
        </Step>
        <Step
          description="Check the threads, then create the tracking. Nothing is created before this step."
          number={4}
          title="Review and create"
        >
          <div className="flex flex-wrap items-center gap-x-[18px] gap-y-2.5 [&_[data-slot=field]]:w-auto">
            <Button
              disabled={busy || !statuses.length || (mode === "per-anime" && !basePath.trim())}
              onClick={() =>
                action(async () => {
                  if (!(await validate(trackingForm, { shouldFocus: true })).success) {
                    return;
                  }
                  if (mode === "per-anime") {
                    const preview = await api.anilist.threads.preview.post({ basePath, statuses });
                    if (preview.error) {
                      throw preview.error;
                    }
                    setProposals(preview.data);
                  } else {
                    setProposals(null);
                  }
                  setPrepared(true);
                })
              }
              variant="outline"
            >
              Prepare tracking
            </Button>
            {prepared ? (
              <Button
                disabled={
                  busy ||
                  !statuses.length ||
                  !selectedCount ||
                  !plugin?.enabled ||
                  !template.sources.length ||
                  (mode === "per-anime" &&
                    (proposals === null ||
                      proposals.length !== selectedCount ||
                      proposals.some(
                        (proposal) => !(proposal.name.trim() && proposal.downloadPath.trim()),
                      )))
                }
                onClick={() =>
                  action(async () => {
                    if (!(await validate(trackingForm, { shouldFocus: true })).success) {
                      return;
                    }
                    const subscription = await createSubscription.mutateAsync({
                      enabled: true,
                      intervalMinutes: Math.max(5, template.intervalMinutes),
                      organization:
                        mode === "per-anime"
                          ? { basePath, mode, overrides: proposals ?? [] }
                          : { mode },
                      statuses,
                      template,
                    });
                    if (!(subscription && "id" in subscription)) {
                      return;
                    }
                    await syncSubscription.mutateAsync(subscription.id);
                    unprepare();
                    await reload();
                  })
                }
              >
                <CheckIcon data-icon="inline-start" />
                Create AniList tracking
              </Button>
            ) : null}
          </div>
          {prepared && !selectedCount ? (
            <p className="text-muted-foreground text-[12px] leading-[1.5]">
              Approve at least one title in step 1.
            </p>
          ) : null}
          {prepared && mode === "per-anime" && proposals !== null && (
            <section aria-label="Proposed threads" className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <strong className="text-[13px]">Proposed threads</strong>
                <Badge variant="outline">{proposals.length} anime(s)</Badge>
              </div>
              <p className="text-muted-foreground text-[12px] leading-[1.5]">
                Check names and folders before creating tracking. An existing thread with the same
                folder is reused.
              </p>
              {proposals.map((proposal) => (
                <div
                  className="border-border flex min-w-0 flex-col gap-3.5 rounded-[12px] border p-[18px]"
                  key={proposal.mediaId}
                >
                  <div className="flex items-center justify-between gap-3">
                    <strong className="text-[13px]">
                      {state.entries.find((entry) => entry.mediaId === proposal.mediaId)?.title ??
                        proposal.name}
                    </strong>
                    <a
                      href={`https://anilist.co/anime/${proposal.mediaId}`}
                      rel="noopener noreferrer"
                      target="_blank"
                    >
                      AniList ↗
                    </a>
                  </div>
                  <FieldGroup>
                    <Field>
                      <FieldLabel htmlFor={`anilist-thread-${proposal.mediaId}`}>
                        Destination thread
                      </FieldLabel>
                      <OptionSelect
                        disabled={busy}
                        id={`anilist-thread-${proposal.mediaId}`}
                        onValueChange={(value) => {
                          const destination = destinations.find((item) => item.id === value);
                          updateProposal(
                            proposal.mediaId,
                            destination
                              ? {
                                  destinationId: destination.id,
                                  downloadPath: destination.downloadPath,
                                  name: destination.name,
                                }
                              : { destinationId: null },
                          );
                        }}
                        options={[
                          { label: "Create a thread", value: newThread },
                          ...destinations.map((destination) => ({
                            label: `${destination.name} · ${destination.downloadPath}`,
                            value: destination.id,
                          })),
                        ]}
                        value={proposal.destinationId ?? newThread}
                      />
                    </Field>
                    {(
                      [
                        ["name", "Thread name", "name"],
                        ["downloadPath", "Download folder", "path"],
                      ] as const
                    ).map(([key, label, id]) => (
                      <Field key={key}>
                        <FieldLabel htmlFor={`anilist-thread-${id}-${proposal.mediaId}`}>
                          {label}
                        </FieldLabel>
                        <Input
                          disabled={busy || proposal.destinationId !== null}
                          id={`anilist-thread-${id}-${proposal.mediaId}`}
                          onChange={(event) =>
                            updateProposal(proposal.mediaId, { [key]: event.target.value })
                          }
                          value={proposal[key]}
                        />
                      </Field>
                    ))}
                  </FieldGroup>
                </div>
              ))}
            </section>
          )}
        </Step>
      </ol>
      <div className="mt-1.5 flex items-center justify-between gap-3">
        <h3 className="text-[13px] font-[650]">
          Active tracking{" "}
          <span className="text-muted-foreground ml-1.5 font-medium tabular-nums">
            {subscriptions.length}
          </span>
        </h3>
      </div>
      {subscriptions.length === 0 ? (
        <p className="text-muted-foreground text-[12px] leading-[1.5]">
          No AniList tracking starts from this thread yet.
        </p>
      ) : null}
      {subscriptions.map((subscription) => (
        <article
          className="flex flex-col gap-3 rounded-[12px] border border-(--line) bg-(--panel) p-4"
          key={subscription.id}
        >
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="data-[on=false]:bg-muted-foreground mt-1.5 size-2 shrink-0 rounded-full bg-(--inbound)"
              data-on={subscription.enabled}
            />
            <div className="min-w-0 flex-1">
              <strong className="block truncate text-[14px] font-[650]">
                {subscription.statuses.map(aniListStatusLabel).join(" + ")}
              </strong>
              <p className="text-muted-foreground mt-[3px] text-[12px] wrap-anywhere">
                {subscription.organization?.mode === "per-anime"
                  ? `One thread per anime in ${subscription.organization.basePath}`
                  : "All anime in this thread"}
              </p>
            </div>
            <Badge variant="outline">
              {subscription.enabled
                ? `${subscription.bindings.filter((binding) => binding.active).length} titles`
                : "Paused"}
            </Badge>
          </div>
          <ul className="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-x-4 gap-y-1 p-0 text-[12px]">
            {subscription.bindings.map((binding) => {
              const rule = automations.find((item) => item.id === binding.ruleId);
              const destination = destinations.find((item) => item.id === rule?.destinationId);
              return (
                <li
                  className="flex min-w-0 gap-2 data-[active=false]:opacity-55"
                  data-active={binding.active}
                  key={binding.mediaId}
                >
                  <a
                    className="truncate font-[550]"
                    href={`https://anilist.co/anime/${binding.mediaId}`}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    {rule?.title ?? `Anime ${binding.mediaId}`}
                  </a>
                  <span
                    className="text-muted-foreground shrink-0"
                    title={destination?.downloadPath}
                  >
                    → {destination?.name ?? "—"}
                  </span>
                </li>
              );
            })}
          </ul>
          {subscription.error !== null && (
            <Alert>
              <AlertDescription>{subscription.error}</AlertDescription>
            </Alert>
          )}
          <footer className="text-muted-foreground flex items-center justify-between gap-3 border-t border-(--line-soft) pt-2.5 text-[11.5px] max-[601px]:flex-col max-[601px]:items-stretch">
            <span>
              {subscription.lastSyncAt === null
                ? "Never synced"
                : `Synced ${relative(subscription.lastSyncAt, now)}`}{" "}
              · every {subscription.intervalMinutes} min
            </span>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                disabled={busy || !plugin?.enabled || !subscription.enabled}
                onClick={() =>
                  action(async () => {
                    await syncSubscription.mutateAsync(subscription.id);
                    await reload();
                  })
                }
                size="sm"
                variant="outline"
              >
                <RefreshCwIcon data-icon="inline-start" />
                Sync now
              </Button>
              <ActionTooltip>
                <Button
                  aria-label={
                    subscription.enabled ? "Pause AniList tracking" : "Resume AniList tracking"
                  }
                  disabled={busy}
                  onClick={() =>
                    action(async () => {
                      await toggleSubscription.mutateAsync(subscription.id, !subscription.enabled);
                      await reload();
                    })
                  }
                  size="icon-sm"
                  variant="ghost"
                >
                  {subscription.enabled ? <PauseIcon /> : <PlayIcon />}
                </Button>
              </ActionTooltip>
              <ActionTooltip>
                <Button
                  aria-label="Remove AniList tracking"
                  className="text-destructive hover:text-destructive"
                  disabled={busy}
                  onClick={() =>
                    action(async () => {
                      await removeSubscription.mutateAsync(subscription.id);
                      await reload();
                    })
                  }
                  size="icon-sm"
                  variant="ghost"
                >
                  <Trash2Icon />
                </Button>
              </ActionTooltip>
            </div>
          </footer>
        </article>
      ))}
    </div>
  );
};

type QueriedAniListPanelProps = Omit<AniListPanelProps, "state" | "reload"> & {
  reloadPlugins: () => Promise<void>;
};

// The automation modal can open on routes whose loaders do not include AniList.
export const QueriedAniListPanel = ({ reloadPlugins, ...props }: QueriedAniListPanelProps) => {
  const { data: live } = useQuery(api.anilist.get.live());
  const [refreshed, setRefreshed] = useState<{
    source: typeof live;
    state: AniListState;
  } | null>(null);
  const state =
    refreshed && refreshed.source === live
      ? refreshed.state
      : live && "subscriptions" in live
        ? live
        : null;
  const reload = async () => {
    const { data: next, error } = await api.anilist.get();
    if (error) {
      throw error;
    }
    setRefreshed({ source: live, state: next });
    await reloadPlugins();
  };
  if (!state) {
    return (
      <p className="text-muted-foreground text-[12px] leading-[1.5]">Loading AniList connection…</p>
    );
  }
  return <AniListPanel {...props} reload={reload} state={state} />;
};
