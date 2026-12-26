import { Autocomplete } from "@base-ui/react/autocomplete";
import { useAtom, useSetAtom } from "jotai";
import {
  ArrowUpRightIcon,
  DownloadIcon,
  HistoryIcon,
  LoaderCircleIcon,
  SearchIcon,
  ZapIcon,
} from "lucide-react";
import { useCallback, useRef } from "react";

import type { LiveState } from "../api/modules/torrents/helpers/projection";
import type { SearchItem } from "../hooks/use-global-search";
import { useGlobalSearch } from "../hooks/use-global-search";
import { globalSearchOpenAtom } from "../state/workspace";
import { AutomationEditor } from "./automation/automation-editor";
import { bytes, percent, torrentStatusLabel } from "./format";
import { OptionSelect } from "./option-select";
import { StatusGlyph } from "./status-glyph";
import { Alert, AlertDescription } from "./ui/alert";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./ui/empty";
import { Field, FieldLabel } from "./ui/field";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./ui/input-group";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/tabs";

const kbdClassName = "border-border rounded-[4px] border px-1 py-px font-mono text-[10px]";

export function GlobalSearchTrigger() {
  const setOpen = useSetAtom(globalSearchOpenAtom);
  return (
    <Button
      aria-keyshortcuts="Meta+k Control+k"
      aria-label="Search everything"
      className="text-muted-foreground aria-expanded:text-muted-foreground h-[34px] w-full justify-start gap-2 rounded-[10px] border-(--line) bg-(--background) px-2.5 py-0 text-[12.5px]/5 font-normal group-data-[collapsible=icon]:mx-auto group-data-[collapsible=icon]:size-9 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:p-0! hover:border-(--line-strong) hover:bg-(--background) hover:text-(--text-secondary) dark:border-(--line) dark:bg-(--background) dark:hover:bg-(--background)"
      onClick={() => setOpen(true)}
      variant="outline"
    >
      <SearchIcon data-icon="inline-start" />
      <span className="overflow-hidden text-ellipsis group-data-[collapsible=icon]:hidden">
        Search everything…
      </span>
      <kbd className="ml-auto shrink-0 rounded-[5px] border border-(--line) bg-(--soft) px-[5px] py-px font-mono text-[10.5px] group-data-[collapsible=icon]:hidden">
        ⌘K
      </kbd>
    </Button>
  );
}

export function GlobalSearch({
  dashboard,
  activeDestination,
}: {
  dashboard: LiveState;
  activeDestination: string | null;
}) {
  const [open, setOpen] = useAtom(globalSearchOpenAtom);
  const inputRef = useRef<HTMLInputElement>(null);
  const installShortcut = useCallback(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== "k"
      ) {
        return;
      }
      const otherDialog = document.querySelector(
        '[role="dialog"][data-open]:not(.global-search-dialog), [role="alertdialog"][data-open]',
      );
      if (otherDialog) {
        return;
      }
      event.preventDefault();
      setOpen((value) => !value);
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [setOpen]);
  return (
    <>
      <div hidden ref={installShortcut} />
      <Dialog onOpenChange={setOpen} open={Boolean(open)}>
        <DialogContent
          className="global-search-dialog flex max-h-[min(760px,calc(100dvh-80px))] w-[min(720px,calc(100vw-32px))] max-w-[min(720px,calc(100vw-32px))] flex-col gap-0 overflow-hidden p-0 shadow-[0_24px_80px_var(--modal-shadow)] ring-0 has-[.global-search-automation]:**:data-[slot=dialog-close]:hidden sm:max-w-[min(720px,calc(100vw-32px))]"
          initialFocus={inputRef}
          showCloseButton
        >
          <DialogTitle className="sr-only">Search everything</DialogTitle>
          <DialogDescription className="sr-only">
            Find torrents across every thread and search your enabled sources. Review a release
            before downloading.
          </DialogDescription>
          {!!open && (
            <SearchContent
              activeDestination={typeof open === "object" ? open.destinationId : activeDestination}
              close={() => setOpen(false)}
              dashboard={dashboard}
              initialQuery={typeof open === "object" ? open.query : ""}
              inputRef={inputRef}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function SearchContent({
  dashboard,
  activeDestination,
  close,
  inputRef,
  initialQuery,
}: {
  dashboard: LiveState;
  activeDestination: string | null;
  close: () => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
  initialQuery: string;
}) {
  const {
    automate,
    automation,
    automationDraft,
    automationRule,
    busy,
    choose,
    currentReview,
    destination,
    download,
    error,
    existing,
    items,
    loading,
    localItems,
    notice,
    openTorrent,
    pluginError,
    query,
    recent,
    release,
    releaseItems,
    retry,
    router,
    scope,
    setAutomationDraft,
    setDestinationId,
    setNotice,
    setReview,
    setScope,
    sourceIds,
    sourceNames,
    sources,
    updateQuery,
  } = useGlobalSearch({ activeDestination, close, dashboard, initialQuery });
  return (
    <Autocomplete.Root<SearchItem>
      autoHighlight="always"
      filter={null}
      inline
      items={items}
      itemToStringValue={(item) =>
        item.kind === "torrent" ? item.torrent.name : (item.group.releases[0]?.title ?? "Release")
      }
      mode="none"
      onValueChange={(value, details) => {
        if (details.reason === "item-press") {
          details.cancel();
        } else {
          updateQuery(value);
        }
      }}
      open
      value={query}
    >
      {automationDraft && automation && "plugins" in automation ? (
        <div className="global-search-automation min-h-0 overflow-y-auto overscroll-contain p-5 [&_.automation-editor]:border-0 [&_.automation-editor]:bg-transparent [&_.automation-editor]:p-0 [&_.notification-automation-heading]:pr-1">
          <AutomationEditor
            close={() => setAutomationDraft(null)}
            destinations={dashboard.host?.destinations ?? []}
            initialDraft={automationDraft}
            onSaved={(rule) => {
              setAutomationDraft(null);
              setReview(null);
              setDestinationId(rule.destinationId);
              setNotice("Automation saved. Manage it in Automations → Rules.");
            }}
            rule={automationRule}
            state={automation}
          />
        </div>
      ) : (
        <>
          <div className="pt-5 pr-11 pb-3 pl-5 max-[540px]:pl-3">
            <Field>
              <FieldLabel className="sr-only" htmlFor="global-search-input">
                Search everything
              </FieldLabel>
              <InputGroup className="h-[42px]">
                <InputGroupAddon>
                  <SearchIcon />
                </InputGroupAddon>
                <Autocomplete.Input
                  aria-label="Search everything"
                  disabled={busy}
                  id="global-search-input"
                  maxLength={1000}
                  placeholder="Search torrents and sources…"
                  ref={inputRef}
                  render={<InputGroupInput />}
                />
                <InputGroupAddon align="inline-end">
                  <kbd className={kbdClassName}>Esc</kbd>
                </InputGroupAddon>
              </InputGroup>
            </Field>
          </div>
          <Tabs
            className="min-h-0 gap-0"
            onValueChange={(value) => {
              if (value === "all" || value === "torrents" || value === "sources") {
                setScope(value);
                setReview(null);
              }
            }}
            value={scope}
          >
            <TabsList aria-label="Search scope" className="mx-5 mb-2" variant="line">
              <TabsTrigger value="all">All</TabsTrigger>
              <TabsTrigger value="torrents">My torrents</TabsTrigger>
              <TabsTrigger value="sources">Sources</TabsTrigger>
            </TabsList>
            <TabsContent
              className="min-h-0 [scrollbar-gutter:stable] overflow-y-auto overscroll-contain px-3 pt-0 pb-3"
              value={scope}
            >
              {!query && recent.length > 0 && (
                <div className="px-2 pt-3 pb-1">
                  <span className="text-muted-foreground flex items-center gap-1.5 text-[11px]">
                    <HistoryIcon className="size-[13px]" /> Recent searches
                  </span>
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {recent.map((text) => (
                      <Button
                        key={text}
                        onClick={() => updateQuery(text)}
                        size="sm"
                        variant="ghost"
                      >
                        {text}
                      </Button>
                    ))}
                  </div>
                </div>
              )}
              <Autocomplete.List aria-label="Search results">
                {localItems.length > 0 && (
                  <Autocomplete.Group items={localItems}>
                    <Autocomplete.GroupLabel className="text-muted-foreground flex items-center justify-between gap-3 px-2 pt-4 pb-2 text-[11px] font-semibold">
                      {query ? "My torrents" : "Active torrents"}
                      <span className="font-normal">All threads · {localItems.length}</span>
                    </Autocomplete.GroupLabel>
                    {localItems.map(
                      (item) =>
                        item.kind === "torrent" && (
                          <Autocomplete.Item
                            className="data-highlighted:bg-accent data-reviewed:bg-accent flex min-h-[66px] cursor-pointer items-center gap-3 rounded-lg px-2.5 py-3 outline-none data-disabled:cursor-wait data-disabled:opacity-60"
                            disabled={busy}
                            key={item.torrent.id}
                            onClick={() => choose(item)}
                            value={item}
                          >
                            <StatusGlyph
                              progress={item.torrent.progress}
                              size={32}
                              status={item.torrent.status}
                            />
                            <div className="flex min-w-0 flex-1 flex-col gap-[5px]">
                              <strong className="overflow-hidden font-medium text-ellipsis whitespace-nowrap">
                                {item.torrent.name}
                              </strong>
                              <span className="text-muted-foreground text-[11px]">
                                {dashboard.destinations.find(
                                  (thread) => thread.id === item.torrent.destinationId,
                                )?.name ?? "Unknown thread"}{" "}
                                · {torrentStatusLabel(item.torrent)} ·{" "}
                                {percent(item.torrent.progress)}
                              </span>
                            </div>
                            <span className="text-muted-foreground flex max-w-[140px] items-center gap-1 text-right text-[11px] max-[540px]:hidden">
                              Open <ArrowUpRightIcon className="size-3.5" />
                            </span>
                          </Autocomplete.Item>
                        ),
                    )}
                  </Autocomplete.Group>
                )}
                {releaseItems.length > 0 && (
                  <Autocomplete.Group items={releaseItems}>
                    <Autocomplete.GroupLabel className="text-muted-foreground flex items-center justify-between gap-3 px-2 pt-4 pb-2 text-[11px] font-semibold">
                      Sources<span className="font-normal">{releaseItems.length} releases</span>
                    </Autocomplete.GroupLabel>
                    {releaseItems.map((item) => {
                      if (item.kind !== "release") {
                        return null;
                      }
                      const [first] = item.group.releases;
                      if (!first) {
                        return null;
                      }
                      const duplicate = dashboard.torrents.find(
                        (torrent) => torrent.id.toLowerCase() === item.group.key,
                      );
                      return (
                        <div className="flex items-center gap-1" key={item.group.key}>
                          <Autocomplete.Item
                            className="data-highlighted:bg-accent data-reviewed:bg-accent flex min-h-[66px] min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-lg px-2.5 py-3 outline-none data-disabled:cursor-wait data-disabled:opacity-60"
                            data-reviewed={currentReview?.key === item.group.key || undefined}
                            disabled={busy}
                            key={item.group.key}
                            onClick={() => choose(item)}
                            value={item}
                          >
                            <span className="border-border text-primary flex size-8 shrink-0 items-center justify-center rounded-lg border">
                              <DownloadIcon className="size-4" />
                            </span>
                            <div className="flex min-w-0 flex-1 flex-col gap-[5px]">
                              <strong className="overflow-hidden font-medium text-ellipsis whitespace-nowrap">
                                {first.title}
                              </strong>
                              <span className="text-muted-foreground text-[11px]">
                                {[
                                  ...new Set(
                                    item.group.releases.map((entry) => sourceNames[entry.sourceId]),
                                  ),
                                ].join(" / ")}{" "}
                                · {first.language ?? "—"} · {bytes(first.size)} ·{" "}
                                {first.seeders ?? "—"} seeds
                              </span>
                            </div>
                            <span className="text-muted-foreground flex max-w-[140px] items-center gap-1 text-right text-[11px] max-[540px]:hidden">
                              {duplicate
                                ? `Already in ${dashboard.destinations.find((thread) => thread.id === duplicate.destinationId)?.name ?? "a thread"}`
                                : "Review"}
                            </span>
                          </Autocomplete.Item>
                          {dashboard.host ? (
                            <Button
                              aria-label={`Automate ${first.workTitle}`}
                              disabled={busy || !automation || !dashboard.host.destinations.length}
                              onClick={() => {
                                setReview(item.group);
                                automate(first);
                              }}
                              size="icon-sm"
                              variant="ghost"
                            >
                              <ZapIcon />
                            </Button>
                          ) : null}
                        </div>
                      );
                    })}
                  </Autocomplete.Group>
                )}
              </Autocomplete.List>
              {items.length === 0 && !loading && (
                <Empty className="px-3 py-[30px]">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <SearchIcon />
                    </EmptyMedia>
                    <EmptyTitle>
                      {query ? "No matches found" : "One search, every thread"}
                    </EmptyTitle>
                    <EmptyDescription>
                      {query
                        ? "Try another title or different keywords."
                        : "Find your downloads or discover a release from your enabled sources."}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}
              {scope !== "torrents" && (
                <div
                  aria-live="polite"
                  className="text-muted-foreground flex flex-wrap gap-2 px-2 pt-3 pb-0 text-[11px] [&_p]:max-w-[480px]"
                >
                  {automation || pluginError ? (
                    pluginError ? (
                      <Alert>
                        <AlertDescription>
                          Unable to load sources. Reopen search to retry.
                        </AlertDescription>
                      </Alert>
                    ) : sourceIds.length ? null : (
                      <span>
                        Enable a source in{" "}
                        <Button
                          onClick={() => {
                            close();
                            void router.navigate({ to: "/settings/plugins" });
                          }}
                          size="sm"
                          variant="link"
                        >
                          Plugins
                        </Button>{" "}
                        to search for releases.
                      </span>
                    )
                  ) : (
                    <span>Loading sources…</span>
                  )}
                  {sourceIds.length > 0 && query.trim().length < 2 && (
                    <span>
                      Type at least two characters to search{" "}
                      {sourceIds.map((id) => sourceNames[id]).join(" and ")}.
                    </span>
                  )}
                  {sources.map((source) => (
                    <div className="flex flex-col gap-2" key={source.sourceId}>
                      <Badge variant="outline">
                        {!!source.loading && <LoaderCircleIcon className="animate-spin" />}
                        {sourceNames[source.sourceId]}
                        {source.sourceId === "tsundere" || source.sourceId.startsWith("rss.")
                          ? " · Recent releases"
                          : ""}{" "}
                        ·{" "}
                        {source.loading
                          ? "Searching…"
                          : source.error
                            ? "Unavailable"
                            : `${source.releases.length} results`}
                      </Badge>
                      {!!source.error && (
                        <Alert>
                          <AlertDescription>
                            {source.error}{" "}
                            <Button
                              disabled={loading || busy}
                              onClick={retry}
                              size="sm"
                              variant="link"
                            >
                              Retry
                            </Button>
                          </AlertDescription>
                        </Alert>
                      )}
                      {!!source.warning && <p>{source.warning}</p>}
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>
          </Tabs>
          {!!(notice || error) && (
            <Alert className="mx-5 mt-0 mb-3 w-auto" variant={error ? "destructive" : "default"}>
              <AlertDescription role="status">{error ?? notice}</AlertDescription>
            </Alert>
          )}
          {!!currentReview && !!release && (
            <div className="border-border bg-muted flex flex-col gap-3 border-t px-5 py-4">
              <div className="flex flex-col gap-[5px]">
                <strong className="font-medium [overflow-wrap:anywhere]">{release.title}</strong>
                <span className="text-muted-foreground text-[11px]">
                  {release.resolution ?? "—"} · {release.language ?? "—"} · {bytes(release.size)} ·{" "}
                  {release.seeders ?? "—"} seeds
                </span>
              </div>
              {dashboard.host ? (
                <Button
                  disabled={busy || !automation || !dashboard.host.destinations.length}
                  onClick={() => automate()}
                  size="sm"
                  variant="ghost"
                >
                  <ZapIcon data-icon="inline-start" />
                  Automate
                </Button>
              ) : null}
              {existing ? (
                <Button disabled={busy} onClick={() => void openTorrent(existing)}>
                  <ArrowUpRightIcon data-icon="inline-start" />
                  Open existing torrent
                </Button>
              ) : (
                <div className="flex items-center gap-4 max-[540px]:flex-wrap">
                  <Field className="min-w-0 flex-1" orientation="horizontal">
                    <FieldLabel className="whitespace-nowrap" htmlFor="global-search-destination">
                      Download to
                    </FieldLabel>
                    <OptionSelect
                      disabled={busy}
                      id="global-search-destination"
                      onValueChange={setDestinationId}
                      options={dashboard.destinations.map((thread) => ({
                        label: thread.name,
                        value: thread.id,
                      }))}
                      value={destination?.id ?? ""}
                    />
                  </Field>
                  <Button disabled={busy || !destination} onClick={() => void download()}>
                    {busy ? (
                      <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
                    ) : (
                      <DownloadIcon data-icon="inline-start" />
                    )}
                    {busy ? "Adding…" : "Download"}
                  </Button>
                </div>
              )}
              {destination && !existing && (
                <span className="text-muted-foreground overflow-hidden font-mono text-[11px] text-ellipsis whitespace-nowrap">
                  {destination.name}
                </span>
              )}
            </div>
          )}
        </>
      )}
      <footer className="border-border text-muted-foreground flex items-center gap-[18px] border-t px-5 py-3 text-[10px] max-[540px]:gap-2.5 max-[540px]:px-3 [.global-search-automation~&]:hidden">
        {(
          [
            [["↑", "↓"], "Navigate"],
            [["↵"], "Open / Review"],
            [["Esc"], "Close"],
          ] as const
        ).map(([keys, label]) => (
          <span className="flex items-center gap-1" key={label}>
            {keys.map((key) => (
              <kbd className={kbdClassName} key={key}>
                {key}
              </kbd>
            ))}{" "}
            {label}
          </span>
        ))}
      </footer>
    </Autocomplete.Root>
  );
}
