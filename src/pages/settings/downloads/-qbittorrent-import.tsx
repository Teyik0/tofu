import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { useMutation, useQuery } from "@teyik0/furin/client";
import { useDeferredValue, useState } from "react";
import * as v from "valibot";

import { pathRowClass, SettingsGroup } from "../-settings-row";
import type {
  ImportPreview,
  ImportPreviewTorrent,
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
import { torrentCount } from "../../../lib/bulk-report";
import { api } from "../../../lib/client";

type Replacements = { from: string; to: string }[];

interface Search {
  folder: string;
  replacements: Replacements;
}

const shownTorrents = 100;
const uncategorized = "Without a category";
const panelClass =
  "border-border flex flex-col gap-4 px-5 py-[22px] not-first:border-t max-[760px]:px-4";
const listClass =
  "border-border m-0 list-none overflow-y-auto rounded-[10px] border p-0 text-[13px]";

function replaced(replacements: Replacements, from: string, to: string) {
  return [...replacements.filter((item) => item.from !== from), { from, to }];
}

export function QbittorrentImport() {
  const { data } = useQuery(api.imports.qbittorrent.get.live());
  const status = data && "waiting" in data ? data : null;
  const [leftReport, setLeftReport] = useState(false);
  const [preview, setPreview] = useState<{ found: ImportPreview; search: Search } | null>(null);
  const reported =
    status !== null && (status.report !== null || status.waiting > 0 || status.resumable > 0);
  if (reported && !(leftReport && status.report?.finished !== false)) {
    return (
      <SettingsGroup legend="Import from qBittorrent">
        <ImportProgress
          leave={() => {
            setPreview(null);
            setLeftReport(true);
          }}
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

async function readPreview({ folder, replacements }: Search) {
  const { data, error } = await api.imports.qbittorrent.preview.post({
    ...(folder ? { folder } : {}),
    replacements,
  });
  if (error) {
    throw error;
  }
  return data;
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
          const search = { folder, replacements: [] };
          setPreview({ found: await readPreview(search), search });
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
  const [closed, setClosed] = useState(false);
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
          {ready.length - checkedFirst} ready · {checkedFirst} checked first ·{" "}
          {refused.length + preview.unreadable} cannot be imported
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
              setPreview({ found: await readPreview(next), search: next });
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
        note={
          preview.unreadable > 0
            ? `${torrentCount(preview.unreadable)} could not be read at all.`
            : null
        }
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
          {preview.running === null && (
            <Field orientation="horizontal">
              <Checkbox
                checked={closed}
                disabled={busy}
                id="qbittorrent-closed"
                onCheckedChange={setClosed}
              />
              <FieldLabel htmlFor="qbittorrent-closed">
                qBittorrent is closed. Tofu cannot see it from here.
              </FieldLabel>
            </Field>
          )}
          <p className="text-muted-foreground text-[13px]">
            Finished torrents that were running seed at once and are checked in the background. The
            others are checked first and stay paused until you resume them. Do not reopen
            qBittorrent with the same torrents running.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy || selected.size === 0 || (preview.running === null && !closed)}
              onClick={() =>
                action(async () => {
                  await start.mutateAsync({
                    ...(search.folder ? { folder: search.folder } : {}),
                    closed,
                    replacements: search.replacements,
                    torrents: [...selected],
                  });
                  started();
                })
              }
              type="button"
            >
              Import {torrentCount(selected.size)}
            </Button>
            <Button
              className="text-foreground"
              disabled={busy}
              onClick={() => setPreview(null)}
              type="button"
              variant="outline"
            >
              Cancel
            </Button>
          </div>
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
                  `${chosen} of ${torrentCount(members.length)}`,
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

function NotImported({
  items,
  legend,
  note,
}: {
  items: Pick<ImportPreviewTorrent, "name" | "paths" | "reason" | "sourceId">[];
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
              {reason} <span className="text-muted-foreground">({members.length})</span>
            </summary>
            <ul className="text-muted-foreground m-0 mt-1.5 list-none p-0 text-[12px]">
              {members.slice(0, shownTorrents).map((item) => (
                <li className="py-0.5 wrap-anywhere" key={item.sourceId}>
                  {[item.name, otherPaths(item)].filter(Boolean).join(" — ")}
                </li>
              ))}
              {members.length > shownTorrents && (
                <li className="py-0.5">and {members.length - shownTorrents} more</li>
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

function reportTitle({ report }: ImportStatus) {
  if (report === null) {
    return "Imported torrents";
  }
  if (!report.finished) {
    return report.stopped ? "Stopping…" : "Importing";
  }
  const imported = `${report.imported} of ${torrentCount(report.total)} imported`;
  return report.stopped ? `Stopped: ${imported}` : imported;
}

function ImportProgress({ leave, status }: { leave: () => void; status: ImportStatus }) {
  const { failed, report, resumable, waiting } = status;
  const stop = useMutation(api.imports.qbittorrent.stop.post);
  const resume = useMutation(api.imports.qbittorrent.resume.post);
  const { action, busy, error } = useAsyncAction("Unable to change this import");
  const running = report?.finished === false;
  return (
    <div aria-busy={busy} className={panelClass}>
      <div role="status">
        {running ? (
          <Progress max={report.total} value={report.done}>
            <ProgressLabel>{reportTitle(status)}</ProgressLabel>
            <ProgressValue>{() => `${report.done} of ${report.total}`}</ProgressValue>
          </Progress>
        ) : (
          <p className="font-medium">{reportTitle(status)}</p>
        )}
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
              onClick={() => action(() => resume.mutateAsync())}
              type="button"
            >
              Resume the {torrentCount(resumable)} that were running
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {failed.length > 0 && (
        <NotImported
          items={failed.map(({ id, name, reason }) => ({ name, paths: [], reason, sourceId: id }))}
          legend="Imported, but the check failed"
          note={null}
        />
      )}
      <NotImported items={report?.notImported ?? []} legend="Not imported" note={null} />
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
