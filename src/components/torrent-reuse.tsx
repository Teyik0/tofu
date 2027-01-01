"use no memo";

import type { FormStore } from "@formisch/react";
import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import { useCallback, useState } from "react";

import type { LiveState } from "../api/modules/torrents/helpers/projection";
import type { ReuseProgress } from "../api/modules/torrents/model";
import { reusePreviewFormSchema, reuseTorrentSchema } from "../api/modules/torrents/model";
import { useAsyncAction } from "../hooks/use-async-action";
import { randomId } from "../lib/browser";
import { api } from "../lib/client";
import { holdsEveryFile } from "../lib/library-sort";
import { sessionAtom } from "../state/workspace";
import { bytes } from "./format";
import { TorrentFileInput } from "./torrent-file-input";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldSet } from "./ui/field";
import { Input } from "./ui/input";
import { Progress } from "./ui/progress";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";

type Preview = NonNullable<Awaited<ReturnType<typeof api.torrents.reuse.preview.post>>["data"]>;
interface Prepared {
  preview: Preview;
  sourceDirectory?: string;
  sourceId?: string;
  torrent: string;
}

export function TorrentReuseModal({
  data,
  destinationId,
  close,
  back,
  done,
}: {
  data: LiveState;
  destinationId: string;
  close: () => void;
  back: () => void;
  done: (id: string | null, destinationId: string | null) => Promise<void>;
}) {
  const session = useAtomValue(sessionAtom);
  const owner = session?.capabilities.owner === true;
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [running, setRunning] = useState(false);
  const { error, run, setError } = useAsyncAction("Unable to inspect existing data");
  const form = useForm({
    initialInput: { sourceDirectory: "", sourceId: "", torrentFile: null },
    schema: reusePreviewFormSchema,
  });
  const sourceId = useField(form, { path: ["sourceId"] });
  const directory = useField(form, { path: ["sourceDirectory"] });
  const torrentFile = useField(form, { path: ["torrentFile"] });
  const preview = useMutation(api.torrents.reuse.preview.post);
  const sources = data.torrents.filter(
    (torrent) => holdsEveryFile(torrent) && !torrent.storageIssue,
  );
  const items = [
    ...sources.map((torrent) => ({ label: torrent.name, value: torrent.id })),
    ...(owner ? [{ label: "Choose a folder on this host…", value: "directory" }] : []),
  ];
  const busy = running || form.isSubmitting;
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!(open || busy)) {
          close();
        }
      }}
      open
    >
      <DialogContent className="[&_details]:text-muted-foreground max-h-[90vh] w-[min(480px,calc(100vw-32px))] max-w-[480px] overflow-y-auto p-6 **:data-[slot=dialog-footer]:-mx-6 **:data-[slot=dialog-footer]:mt-5 **:data-[slot=dialog-footer]:-mb-6 **:data-[slot=dialog-footer]:border-t **:data-[slot=dialog-footer]:border-(--line) **:data-[slot=dialog-footer]:px-6 **:data-[slot=dialog-footer]:py-3.5 **:data-[slot=dialog-header]:mb-1.5 **:data-[slot=dialog-title]:text-[19px] **:data-[slot=dialog-title]:font-[650] **:data-[slot=field-description]:wrap-anywhere **:data-[slot=input-group]:h-9 sm:max-w-[480px] [&_details]:text-[11px] [&_details[open]_summary]:mb-3 [&_form]:min-w-0">
        <DialogHeader>
          <DialogTitle>Reuse existing files</DialogTitle>
          <DialogDescription>
            Seed another torrent without renaming your files. All target data must match; no missing
            pieces will be downloaded.
          </DialogDescription>
        </DialogHeader>
        {prepared ? (
          <ReuseConfirmation
            back={() => setPrepared(null)}
            destinationId={destinationId}
            destinations={data.destinations}
            done={async (id, destination) => {
              await done(id, destination);
              close();
            }}
            onBusy={setRunning}
            prepared={prepared}
          />
        ) : (
          <Form
            of={form}
            onSubmit={async (input) => {
              await run(async () => {
                if (
                  !(input.torrentFile && input.sourceId) ||
                  (input.sourceId === "directory" && !input.sourceDirectory.trim())
                ) {
                  throw new Error("Choose a torrent file and an existing source torrent or folder");
                }
                const selectedFile = input.torrentFile;
                const encoded = await new Promise<string>((resolve, reject) => {
                  const reader = new FileReader();
                  reader.onload = () =>
                    typeof reader.result === "string"
                      ? resolve(reader.result.slice(reader.result.indexOf(",") + 1))
                      : reject(new Error("Unable to read the torrent file"));
                  reader.onerror = () =>
                    reject(reader.error ?? new Error("Unable to read the torrent file"));
                  reader.readAsDataURL(selectedFile);
                });
                const source =
                  input.sourceId === "directory"
                    ? { sourceDirectory: input.sourceDirectory.trim() }
                    : { sourceId: input.sourceId };
                const result = await preview.mutateAsync({ ...source, torrent: encoded });
                if (!result) {
                  throw new Error("Unable to inspect the selected data");
                }
                setPrepared({ ...source, preview: result, torrent: encoded });
              });
            }}
          >
            <FieldSet disabled={busy}>
              <FieldGroup>
                <TorrentFileInput
                  disabled={busy}
                  file={torrentFile.input ?? null}
                  onChange={torrentFile.onChange}
                  onError={setError}
                />
                <Field>
                  <FieldLabel htmlFor="reuse-source">Existing data</FieldLabel>
                  <ReuseSelect
                    id="reuse-source"
                    items={items}
                    onChange={sourceId.onChange}
                    placeholder="Choose a completed torrent"
                    value={sourceId.input || null}
                  />
                  <FieldDescription>
                    Different folder and file names are supported. Symbolic links and links between
                    volumes are not supported.
                  </FieldDescription>
                </Field>
                {sourceId.input === "directory" ? (
                  <Field>
                    <FieldLabel htmlFor="reuse-directory">Source folder on this host</FieldLabel>
                    <Input
                      {...directory.props}
                      id="reuse-directory"
                      onChange={(event) => directory.onChange(event.target.value)}
                      placeholder="/path/to/existing/files"
                      required
                      value={directory.input ?? ""}
                    />
                  </Field>
                ) : null}
                {getDeepError(form) || error ? (
                  <Alert variant="destructive">
                    <AlertDescription>{getDeepError(form) ?? error}</AlertDescription>
                  </Alert>
                ) : null}
              </FieldGroup>
            </FieldSet>
            <DialogFooter className="mt-6">
              <Button disabled={busy} onClick={back} type="button" variant="outline">
                Back
              </Button>
              <Button disabled={busy} type="submit">
                {busy ? "Inspecting…" : "Find matching files"}
              </Button>
            </DialogFooter>
          </Form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function ReuseConfirmation({
  prepared,
  destinations,
  destinationId,
  onBusy,
  back,
  done,
}: {
  prepared: Prepared;
  destinations: LiveState["destinations"];
  destinationId: string;
  onBusy: (busy: boolean) => void;
  back: () => void;
  done: (id: string, destinationId: string) => Promise<void>;
}) {
  const form = useForm({
    initialInput: {
      ...prepared,
      destinationId,
      files: prepared.preview.files.map((file) => ({
        index: file.index,
        sourcePath: file.suggested,
      })),
      operationId: randomId(),
      paused: false,
    },
    schema: reuseTorrentSchema,
  });
  const destination = useField(form, { path: ["destinationId"] });
  const paused = useField(form, { path: ["paused"] });
  const operation = useField(form, { path: ["operationId"] });
  const [progress, setProgress] = useState<ReuseProgress | null>(null);
  const { error, run } = useAsyncAction("Unable to reuse existing files");
  const start = useMutation(api.torrents.reuse.post);
  const busy = form.isSubmitting;
  // Re-attached on `busy`/`operationId` changes: reports busy and polls; cleanup stops and resets.
  const syncVerification = useCallback(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onBusy(busy);
    const poll = async () => {
      try {
        const result = await api.torrents.reuse({ operationId: operation.input ?? "" }).get();
        if (active && result.data && !result.error) {
          setProgress(result.data);
        }
      } catch {
        // The submission reports connection failures; progress is best effort.
      }
      if (active) {
        timer = setTimeout(poll, 500);
      }
    };
    if (busy) {
      void poll();
    }
    return () => {
      active = false;
      clearTimeout(timer);
      onBusy(false);
    };
  }, [busy, onBusy, operation.input]);
  return (
    <>
      <span aria-hidden="true" className="hidden" ref={syncVerification} />
      <Form
        of={form}
        onSubmit={async (input) => {
          await run(async () => {
            const result = await start.mutateAsync(input);
            if (!result) {
              throw new Error("Unable to activate the verified torrent");
            }
            await done(result.id, input.destinationId);
          });
        }}
      >
        <FieldSet disabled={busy}>
          <FieldGroup>
            <p className="text-sm font-medium">{prepared.preview.name}</p>
            {prepared.preview.files.map((file, index) => (
              <ReuseFileField file={file} form={form} index={index} key={file.index} />
            ))}
            <Field>
              <FieldLabel htmlFor="reuse-destination">Destination</FieldLabel>
              <ReuseSelect
                id="reuse-destination"
                items={destinations.map((item) => ({ label: item.name, value: item.id }))}
                onChange={destination.onChange}
                value={destination.input}
              />
              <FieldDescription>
                The destination must be on the same filesystem as the source files.
              </FieldDescription>
            </Field>
            <Field orientation="horizontal">
              <Checkbox
                checked={paused.input === true}
                id="reuse-paused"
                onCheckedChange={(value) => paused.onChange(value === true)}
              />
              <FieldLabel htmlFor="reuse-paused">Add paused</FieldLabel>
            </Field>
            <Alert>
              <AlertDescription>
                Shared data is protected against writes in Tofu. Repairing either torrent first
                creates a private copy and requires additional disk space.
              </AlertDescription>
            </Alert>
          </FieldGroup>
        </FieldSet>
        {busy ? (
          <div className="mt-4" role="status">
            <p>
              {progress?.stage === "verifying"
                ? "Verifying torrent pieces…"
                : progress?.stage === "committing"
                  ? "Activating verified torrent…"
                  : "Preparing protected storage…"}
            </p>
            <Progress
              aria-label="Verification progress"
              className="mt-2"
              max={progress?.total || 1}
              value={progress?.verified ?? 0}
            />
            <p className="text-muted-foreground text-xs">
              Other torrent operations wait until this verification finishes.
            </p>
          </div>
        ) : null}
        {getDeepError(form) || error ? (
          <Alert className="mt-4" variant="destructive">
            <AlertDescription>{getDeepError(form) ?? error}</AlertDescription>
          </Alert>
        ) : null}
        <DialogFooter className="mt-6">
          {busy ? (
            <Button
              disabled={progress?.stage === "committing"}
              onClick={() =>
                void run(async () => {
                  const { error: failure } = await api.torrents
                    .reuse({ operationId: operation.input ?? "" })
                    .cancel.post();
                  if (failure) {
                    throw failure;
                  }
                })
              }
              type="button"
              variant="outline"
            >
              Cancel verification
            </Button>
          ) : (
            <Button onClick={back} type="button" variant="outline">
              Back
            </Button>
          )}
          <Button
            disabled={busy || prepared.preview.files.some((file) => file.candidates.length === 0)}
            type="submit"
          >
            {busy ? "Verifying…" : "Verify and add torrent"}
          </Button>
        </DialogFooter>
      </Form>
    </>
  );
}

function ReuseFileField({
  form,
  index,
  file,
}: {
  form: FormStore<typeof reuseTorrentSchema>;
  index: number;
  file: Preview["files"][number];
}) {
  const field = useField(form, { path: ["files", index, "sourcePath"] });
  return (
    <Field data-invalid={Boolean(field.errors)}>
      <FieldLabel className="break-all" htmlFor={`reuse-file-${index}`}>
        {file.path} · {bytes(file.length)}
      </FieldLabel>
      <ReuseSelect
        id={`reuse-file-${index}`}
        items={file.candidates.map((path) => ({ label: path, value: path }))}
        onChange={field.onChange}
        placeholder={
          file.candidates.length
            ? "Choose the matching source file"
            : "No source file has the expected size"
        }
        value={field.input || null}
      />
    </Field>
  );
}

function ReuseSelect({
  id,
  items,
  onChange,
  placeholder,
  value,
}: {
  id: string;
  items: { label: string; value: string }[];
  onChange: (value: string) => void;
  placeholder?: string;
  value: string | null | undefined;
}) {
  return (
    <Select items={items} onValueChange={(next) => onChange(next ?? "")} value={value}>
      <SelectTrigger id={id}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
