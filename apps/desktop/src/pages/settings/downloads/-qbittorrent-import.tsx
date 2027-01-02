"use no memo";

import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { useMutation, useQuery } from "@teyik0/furin/client";
import { Link } from "@teyik0/furin/link";
import { useDeferredValue, useState } from "react";
import * as v from "valibot";

import { pathRowClass, SettingsGroup } from "../-settings-row";
import type {
  ImportPreview,
  ImportPreviewTorrent,
  ImportReport,
  ImportStatus,
} from "../../../api/modules/qbittorrent-import/model";
import { bytes } from "../../../components/format";
import { Alert, AlertDescription, AlertTitle } from "../../../components/ui/alert";
import { Button } from "../../../components/ui/button";
import { Checkbox } from "../../../components/ui/checkbox";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { Progress, ProgressLabel, ProgressValue } from "../../../components/ui/progress";
import { useAsyncAction } from "../../../hooks/use-async-action";
import { copyText } from "../../../lib/browser";
import { torrentCount } from "../../../lib/bulk-report";
import { api } from "../../../lib/client";

type Replacements = { from: string; to: string }[];

interface Search {
  folder: string | undefined;
  replacements: Replacements;
}

interface Resumed {
  refused: number;
  resumed: number;
}

const shownTorrents = 100;
const uncategorized = "Without a category";
const panelClass =
  "border-border flex flex-col gap-4 px-5 py-[22px] not-first:border-t max-[760px]:px-4";
const listClass =
  "border-border m-0 list-none overflow-y-auto rounded-[10px] border p-0 text-[13px]";

function number(value: number) {
  return value.toLocaleString("en-US");
}

function replaced(replacements: Replacements, from: string, to: string) {
  return [...replacements.filter((item) => item.from !== from), { from, to }];
}

export function QbittorrentImport() {
  const { data } = useQuery(api.imports.qbittorrent.get.live());
  const status = data && "waiting" in data ? data : null;
  const [leftReport, setLeftReport] = useState(false);
  const [resumed, setResumed] = useState<Resumed | null>(null);
  const [preview, setPreview] = useState<{ found: ImportPreview; search: Search } | null>(null);
  const reported =
    status !== null &&
    (status.report !== null || status.waiting > 0 || status.resumable > 0 || resumed !== null);
  if (reported && !(leftReport && status.report?.finished !== false)) {
    return (
      <SettingsGroup legend="Import from qBittorrent">
        <ImportProgress
          leave={() => {
            setPreview(null);
            setLeftReport(true);
            setResumed(null);
          }}
          resumed={resumed}
          setResumed={setResumed}
          status={status}
        />
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup legend="Import from qBittorrent">
      <ImportSearch disabled={status === null} setPreview={setPreview} />
      {preview === null ? null : (
        <ImportChoice
          key={JSON.stringify(preview.search)}
          preview={preview.found}
          search={preview.search}
          setPreview={setPreview}
          started={() => setLeftReport(false)}
        />
      )}
    </SettingsGroup>
  );
}

function ImportSearch({
  disabled,
  setPreview,
}: {
  disabled: boolean;
  setPreview: (preview: { found: ImportPreview; search: Search }) => void;
}) {
  const form = useForm({
    initialInput: { folder: "" },
    schema: v.object({ folder: v.pipe(v.string(), v.trim(), v.maxLength(4096)) }),
  });
  const folderField = useField(form, { path: ["folder"] });
  const { action, busy, error } = useAsyncAction("Unable to read the qBittorrent data");
  return (
    <Form
      aria-busy={busy}
      of={form}
      onSubmit={({ folder }) => {
        action(async () => {
          const search = { folder: folder || undefined, replacements: [] };
          const { data, error: refused } = await api.imports.qbittorrent.preview.post(search);
          if (refused) {
            throw refused;
          }
          setPreview({ found: data, search });
        });
      }}
    >
      <Field className={pathRowClass} data-invalid={error !== null}>
        <FieldContent>
          <FieldLabel htmlFor="qbittorrent-folder">qBittorrent data folder</FieldLabel>
          <FieldDescription id="qbittorrent-folder-description">
            Tofu keeps your files where they are and changes nothing in qBittorrent. You choose what
            to import after seeing the list. Leave empty to look in the usual folder. In a
            container, mount the folder read-only and enter its path.
          </FieldDescription>
        </FieldContent>
        <div className="flex w-full gap-2 max-[480px]:flex-col">
          <Input
            {...folderField.props}
            aria-describedby="qbittorrent-folder-description"
            aria-invalid={error !== null}
            autoComplete="off"
            className="w-full"
            disabled={busy || disabled}
            id="qbittorrent-folder"
            onChange={(event) => folderField.onChange(event.target.value)}
            placeholder="Found automatically"
            spellCheck={false}
            value={folderField.input ?? ""}
          />
          <Button
            className="text-foreground"
            disabled={busy || disabled}
            type="submit"
            variant="outline"
          >
            {busy ? "Reading…" : "Show torrents"}
          </Button>
        </div>
        <FieldError>{error ?? getDeepError(form)}</FieldError>
      </Field>
    </Form>
  );
}

function MissingFolder({
  busy,
  folder,
  locate,
  torrents,
}: {
  busy: boolean;
  folder: string;
  locate: (to: string) => void;
  torrents: number;
}) {
  const form = useForm({
    initialInput: { to: "" },
    schema: v.object({
      to: v.pipe(
        v.string(),
        v.trim(),
        v.minLength(1, "Enter the folder that contains the files now"),
        v.maxLength(4096),
      ),
    }),
  });
  const toField = useField(form, { path: ["to"] });
  const id = `replace-${folder}`;
  const [failure] = toField.errors ?? [];
  return (
    <Form of={form} onSubmit={({ to }) => locate(to)}>
      <Field data-invalid={failure !== undefined}>
        <FieldLabel className="wrap-anywhere" htmlFor={id}>
          {folder} was not found ({torrentCount(torrents)})
        </FieldLabel>
        <div className="flex w-full gap-2 max-[480px]:flex-col">
          <Input
            {...toField.props}
            aria-invalid={failure !== undefined}
            autoComplete="off"
            className="w-full"
            disabled={busy}
            id={id}
            onChange={(event) => toField.onChange(event.target.value)}
            placeholder="Where are these files now?"
            spellCheck={false}
            value={toField.input ?? ""}
          />
          <Button className="text-foreground" disabled={busy} type="submit" variant="outline">
            Look again
          </Button>
        </div>
        <FieldError>{failure}</FieldError>
      </Field>
    </Form>
  );
}

function unreadableNote(count: number) {
  return `${torrentCount(count)} could not be read at all.`;
}

function startsAs({ stopped }: ImportPreviewTorrent) {
  return stopped ? "Stays paused, as in qBittorrent" : "Seeds at once";
}

function otherPaths({ name, paths }: Pick<ImportPreviewTorrent, "name" | "paths">) {
  return paths.length === 1 && paths[0] === name ? "" : paths.join(", ");
}

function readyOf(torrents: ImportPreviewTorrent[]) {
  return torrents.filter(({ verdict }) => verdict !== "refused");
}

function ImportChoice({
  preview,
  search,
  setPreview,
  started,
}: {
  preview: ImportPreview;
  search: Search;
  setPreview: (preview: { found: ImportPreview; search: Search } | null) => void;
  started: () => void;
}) {
  const ready = readyOf(preview.torrents);
  const refused = preview.torrents.filter(({ verdict }) => verdict === "refused");
  const checkedFirst = ready.filter(({ verdict }) => verdict === "checked").length;
  const [selected, setSelected] = useState<ReadonlySet<string>>(
    () => new Set(ready.map(({ sourceId }) => sourceId)),
  );
  const start = useMutation(api.imports.qbittorrent.post);
  const { action, busy, error } = useAsyncAction("Unable to import these torrents");
  const choose = (torrents: ImportPreviewTorrent[], checked: boolean) => {
    const next = new Set(selected);
    for (const { sourceId } of torrents) {
      if (checked) {
        next.add(sourceId);
      } else {
        next.delete(sourceId);
      }
    }
    setSelected(next);
  };
  return (
    <div aria-busy={busy} className={panelClass}>
      <div>
        <p className="wrap-anywhere">
          {torrentCount(preview.torrents.length + preview.unreadable)} found in {preview.folder}
        </p>
        <p className="text-muted-foreground text-[13px]">
          {number(ready.length - checkedFirst)} ready · {number(checkedFirst)} checked first ·{" "}
          {number(refused.length + preview.unreadable)} cannot be imported
        </p>
      </div>
      {preview.missingFolders.map(({ folder, torrents }) => (
        <MissingFolder
          busy={busy}
          folder={folder}
          key={folder}
          locate={(to) =>
            action(async () => {
              const next = {
                ...search,
                replacements: replaced(search.replacements, folder, to),
              };
              const { data, error: failure } = await api.imports.qbittorrent.preview.post(next);
              if (failure) {
                throw failure;
              }
              setPreview({ found: data, search: next });
            })
          }
          torrents={torrents}
        />
      ))}
      {ready.length > 0 && (
        <TorrentChoice
          categories={preview.categories}
          choose={choose}
          disabled={busy}
          selected={selected}
          torrents={ready}
        />
      )}
      <NotImported
        items={refused}
        legend="Cannot be imported"
        note={preview.unreadable > 0 ? unreadableNote(preview.unreadable) : null}
      />
      {ready.length > 0 && (
        <>
          {preview.running === true && (
            <Alert>
              <AlertTitle>qBittorrent is open</AlertTitle>
              <AlertDescription>
                Close it before you import, so that both programs never write the same files.
              </AlertDescription>
            </Alert>
          )}
          <ImportStart
            asksClosed={preview.running === null}
            busy={busy}
            cancel={() => setPreview(null)}
            chosen={selected.size}
            start={(closed) =>
              action(async () => {
                await start.mutateAsync({ ...search, closed, torrents: [...selected] });
                started();
              })
            }
          />
        </>
      )}
      {error !== null && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function ImportStart({
  asksClosed,
  busy,
  cancel,
  chosen,
  start,
}: {
  asksClosed: boolean;
  busy: boolean;
  cancel: () => void;
  chosen: number;
  start: (closed: boolean) => void;
}) {
  const form = useForm({
    initialInput: { closed: false },
    schema: v.object({
      closed: v.pipe(
        v.boolean(),
        v.check((closed) => closed || !asksClosed, "Close qBittorrent, then tick this box"),
      ),
    }),
  });
  const closedField = useField(form, { path: ["closed"] });
  const [failure] = closedField.errors ?? [];
  return (
    <Form
      className="flex flex-col gap-4"
      of={form}
      onSubmit={({ closed }) => {
        start(closed);
      }}
    >
      {asksClosed ? (
        <Field data-invalid={failure !== undefined} orientation="horizontal">
          <Checkbox
            aria-invalid={failure !== undefined}
            checked={closedField.input === true}
            disabled={busy}
            id="qbittorrent-closed"
            onCheckedChange={(value) => closedField.onChange(value === true)}
          />
          <FieldContent>
            <FieldLabel htmlFor="qbittorrent-closed">
              qBittorrent is closed. Tofu cannot see it from here.
            </FieldLabel>
            <FieldError>{failure}</FieldError>
          </FieldContent>
        </Field>
      ) : null}
      <p className="text-muted-foreground text-[13px]">
        Finished torrents that were running seed at once and are checked in the background. The
        others are checked first and stay paused until you resume them. Do not reopen qBittorrent
        with the same torrents running.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button disabled={busy || chosen === 0} type="submit">
          Import {torrentCount(chosen)}
        </Button>
        <Button
          className="text-foreground"
          disabled={busy}
          onClick={cancel}
          type="button"
          variant="outline"
        >
          Cancel
        </Button>
      </div>
    </Form>
  );
}

function ChoiceRow({
  checked,
  description,
  disabled,
  id,
  indeterminate,
  label,
  onChange,
}: {
  checked: boolean;
  description: string;
  disabled: boolean;
  id: string;
  indeterminate?: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <li className="border-border flex items-start gap-3 px-3 py-2 not-first:border-t">
      <Checkbox
        checked={checked}
        className="mt-0.5"
        disabled={disabled}
        id={id}
        indeterminate={indeterminate}
        onCheckedChange={onChange}
      />
      <label className="min-w-0 flex-1 wrap-anywhere" htmlFor={id}>
        {label}
        <span className="text-muted-foreground block text-[12px]">{description}</span>
      </label>
    </li>
  );
}

function TorrentChoice({
  categories,
  choose,
  disabled,
  selected,
  torrents,
}: {
  categories: ImportPreview["categories"];
  choose: (torrents: ImportPreviewTorrent[], checked: boolean) => void;
  disabled: boolean;
  selected: ReadonlySet<string>;
  torrents: ImportPreviewTorrent[];
}) {
  const [query, setQuery] = useState("");
  const wanted = useDeferredValue(query.trim().toLowerCase());
  const groups = [...Map.groupBy(torrents, ({ category }) => category ?? "")].sort(
    ([first], [second]) => first.localeCompare(second),
  );
  const matching = wanted
    ? torrents.filter(({ name }) => name.toLowerCase().includes(wanted))
    : torrents;
  const chosenMatching = matching.filter(({ sourceId }) => selected.has(sourceId)).length;
  return (
    <>
      <section aria-labelledby="import-categories-label" className="flex flex-col gap-2">
        <h4 className="font-medium" id="import-categories-label">
          Categories
        </h4>
        <ul className={`${listClass} max-h-56`}>
          {groups.map(([category, members]) => {
            const chosen = members.filter(({ sourceId }) => selected.has(sourceId)).length;
            const target = categories.find(({ names }) => names.includes(category));
            return (
              <ChoiceRow
                checked={chosen === members.length}
                description={[
                  `${number(chosen)} of ${torrentCount(members.length)}`,
                  ...(target
                    ? [`${target.destinationId ? "existing" : "new"} tab for ${target.folder}`]
                    : []),
                ].join(" · ")}
                disabled={disabled}
                id={`import-category-${category}`}
                indeterminate={chosen > 0 && chosen < members.length}
                key={category}
                label={category || uncategorized}
                onChange={(checked) => choose(members, checked)}
              />
            );
          })}
        </ul>
      </section>
      <section aria-labelledby="import-torrents-label" className="flex flex-col gap-2">
        <h4 className="font-medium" id="import-torrents-label">
          Torrents
        </h4>
        {torrents.length > shownTorrents && (
          <Input
            aria-label="Find a torrent to import"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Find a torrent"
            type="search"
            value={query}
          />
        )}
        <ul className={`${listClass} max-h-80`}>
          {matching.length > 1 && (
            <ChoiceRow
              checked={chosenMatching === matching.length}
              description={`${number(chosenMatching)} of ${number(matching.length)} chosen`}
              disabled={disabled}
              id="import-all"
              indeterminate={chosenMatching > 0 && chosenMatching < matching.length}
              label={wanted ? `All ${number(matching.length)} found` : "All torrents"}
              onChange={(checked) => choose(matching, checked)}
            />
          )}
          {matching.slice(0, shownTorrents).map((torrent) => (
            <ChoiceRow
              checked={selected.has(torrent.sourceId)}
              description={[
                bytes(torrent.length),
                torrent.reason ?? startsAs(torrent),
                ...torrent.notes,
              ].join(" · ")}
              disabled={disabled}
              id={`import-${torrent.sourceId}`}
              key={torrent.sourceId}
              label={torrent.name}
              onChange={(checked) => choose([torrent], checked)}
            />
          ))}
        </ul>
        {matching.length > shownTorrents && (
          <p className="text-muted-foreground text-[12px]">
            {shownTorrents} of {torrentCount(matching.length)} shown. Search to find the others, or
            choose by category.
          </p>
        )}
      </section>
    </>
  );
}

function CopyMagnet({ magnet, name }: { magnet: string; name: string }) {
  const [copied, setCopied] = useState(false);
  const { action, busy, error } = useAsyncAction("Unable to copy this link");
  return (
    <>
      <Button
        aria-label={`Copy magnet link of ${name}`}
        className="text-foreground ml-2"
        disabled={busy}
        onClick={() =>
          action(async () => {
            await copyText(magnet);
            setCopied(true);
          })
        }
        size="xs"
        type="button"
        variant="outline"
      >
        {copied ? "Copied" : "Copy magnet link"}
      </Button>
      {error !== null && <span role="alert"> {error}</span>}
    </>
  );
}

function FailedChecks({ failed }: Pick<ImportStatus, "failed">) {
  if (failed.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="import-failed-label" className="flex flex-col gap-2">
      <h4 className="font-medium" id="import-failed-label">
        Imported, but the check failed ({number(failed.length)})
      </h4>
      <p className="text-muted-foreground text-[13px]">
        Open a torrent to see its files and repair it.
      </p>
      <ul className={`${listClass} max-h-80`}>
        {failed.slice(0, shownTorrents).map(({ id, name, reason }) => (
          <li className="border-border px-3 py-2 wrap-anywhere not-first:border-t" key={id}>
            <Link className="underline underline-offset-4" search={{ torrent: id }} to="/">
              {name}
            </Link>
            <span className="text-muted-foreground block text-[12px]">{reason}</span>
          </li>
        ))}
        {failed.length > shownTorrents && (
          <li className="border-border border-t px-3 py-2">
            and {number(failed.length - shownTorrents)} more
          </li>
        )}
      </ul>
    </section>
  );
}

function NotImported({
  items,
  legend,
  note,
}: {
  items: ImportReport["notImported"];
  legend: string;
  note: string | null;
}) {
  if (items.length === 0 && note === null) {
    return null;
  }
  const reasons = [...Map.groupBy(items, ({ reason }) => reason ?? "")].sort(
    ([, first], [, second]) => second.length - first.length,
  );
  return (
    <section aria-label={legend} className="flex flex-col gap-2">
      <h4 className="font-medium">{legend}</h4>
      <div className={`${listClass} max-h-80`}>
        {reasons.map(([reason, members]) => (
          <details className="border-border px-3 py-2 not-first:border-t" key={reason}>
            <summary className="wrap-anywhere">
              {reason} <span className="text-muted-foreground">({number(members.length)})</span>
            </summary>
            <ul className="text-muted-foreground m-0 mt-1.5 list-none p-0 text-[12px]">
              {members.slice(0, shownTorrents).map((item) => (
                <li className="py-0.5 wrap-anywhere" key={item.sourceId}>
                  {[item.name, otherPaths(item)].filter(Boolean).join(" — ")}
                  {item.magnet !== null && <CopyMagnet magnet={item.magnet} name={item.name} />}
                </li>
              ))}
              {members.length > shownTorrents && (
                <li className="py-0.5">and {number(members.length - shownTorrents)} more</li>
              )}
            </ul>
          </details>
        ))}
        {note === null ? null : (
          <p className="border-border px-3 py-2 not-first:border-t">{note}</p>
        )}
      </div>
    </section>
  );
}

function otherTorrents({ known, leftOut }: ImportReport) {
  return [
    ...(leftOut > 0 ? [`${number(leftOut)} left out`] : []),
    ...(known > 0 ? [`${number(known)} already in your library`] : []),
  ].join(" · ");
}

function reportTitle({ report }: ImportStatus) {
  if (report === null) {
    return "Imported torrents";
  }
  if (!report.finished) {
    return report.stopped ? "Stopping…" : "Importing";
  }
  const imported = `${number(report.imported)} of ${torrentCount(report.found)} imported`;
  return report.stopped ? `Stopped: ${imported}` : imported;
}

function ImportProgress({
  leave,
  resumed,
  setResumed,
  status,
}: {
  leave: () => void;
  resumed: Resumed | null;
  setResumed: (resumed: Resumed | null) => void;
  status: ImportStatus;
}) {
  const { failed, report, resumable, waiting } = status;
  const stop = useMutation(api.imports.qbittorrent.stop.post);
  const resume = useMutation(api.imports.qbittorrent.resume.post);
  const { action, busy, error } = useAsyncAction("Unable to change this import");
  const running = report?.finished === false;
  const others = report === null ? "" : otherTorrents(report);
  return (
    <div aria-busy={busy} className={panelClass}>
      <div className="flex flex-col gap-1.5" role="status">
        {running ? (
          <Progress max={report.total} value={report.done}>
            <ProgressLabel>{reportTitle(status)}</ProgressLabel>
            <ProgressValue>
              {() => `${number(report.done)} of ${number(report.total)}`}
            </ProgressValue>
          </Progress>
        ) : (
          <p className="font-medium">{reportTitle(status)}</p>
        )}
        {others !== "" && <p className="text-muted-foreground text-[13px]">{others}</p>}
        {!running && report?.stopped ? (
          <p className="text-muted-foreground text-[13px]">
            {torrentCount(report.total - report.done)} were not reached. Import again to continue:
            what is already here is skipped.
          </p>
        ) : null}
        {waiting > 0 && (
          <p className="text-muted-foreground text-[13px]">
            {torrentCount(waiting)} left to check. You can use Tofu meanwhile, and the checks
            continue after a restart.
          </p>
        )}
      </div>
      {resumable > 0 && (
        <Alert>
          <AlertTitle>{torrentCount(resumable)} were running in qBittorrent</AlertTitle>
          <AlertDescription className="flex flex-col items-start gap-3">
            Their files are checked. Tofu starts to download the missing parts once you resume them.
            Torrents whose check failed stay paused.
            <Button
              disabled={busy}
              onClick={() => action(async () => setResumed(await resume.mutateAsync()))}
              type="button"
            >
              Resume the {torrentCount(resumable)} that were running
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {resumed !== null && (
        <Alert>
          <AlertTitle>{torrentCount(resumed.resumed)} resumed</AlertTitle>
          <AlertDescription className="flex flex-col items-start gap-1">
            {resumed.refused > 0 &&
              `${torrentCount(resumed.refused)} could not be resumed. The list says why.`}
            <Link className="text-foreground underline underline-offset-4" to="/">
              Show the list of torrents
            </Link>
          </AlertDescription>
        </Alert>
      )}
      <FailedChecks failed={failed} />
      <NotImported
        items={report?.notImported ?? []}
        legend="Not imported"
        note={report && report.unreadable > 0 ? unreadableNote(report.unreadable) : null}
      />
      {!running && report && report.imported > 0 ? (
        <p className="text-muted-foreground text-[13px]">
          Before you open qBittorrent again, remember that both programs now know these torrents.
          Remove them from qBittorrent without deleting their files.
        </p>
      ) : null}
      <div>
        {running ? (
          <Button
            className="text-foreground"
            disabled={busy || report.stopped}
            onClick={() => action(() => stop.mutateAsync())}
            type="button"
            variant="outline"
          >
            Stop
          </Button>
        ) : (
          <Button
            className="text-foreground"
            disabled={busy}
            onClick={leave}
            type="button"
            variant="outline"
          >
            Import other torrents
          </Button>
        )}
      </div>
      {error !== null && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
