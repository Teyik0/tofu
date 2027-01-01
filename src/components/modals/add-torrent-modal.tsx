"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { LinkIcon } from "lucide-react";
import { useState } from "react";

import { addTorrentFormSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { playSoundCue } from "../../lib/sound-cues";
import { TorrentFileInput } from "../torrent-file-input";
import { TorrentReuseModal } from "../torrent-reuse";
import { Button } from "../ui/button";
import { Field, FieldLabel } from "../ui/field";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";
import { TorrentAddOptions, trackerLines } from "./torrent-fields";

export function AddTorrentModal(props: OperationProps<"add">) {
  const [reuse, setReuse] = useState(false);
  if (reuse) {
    return (
      <TorrentReuseModal
        back={() => setReuse(false)}
        close={props.close}
        data={props.data}
        destinationId={props.modal.destinationId}
        done={props.done}
      />
    );
  }
  return <DownloadTorrentModal {...props} reuse={() => setReuse(true)} />;
}

function DownloadTorrentModal({
  modal,
  data,
  close,
  done,
  reuse,
}: OperationProps<"add"> & { reuse: () => void }) {
  const upload = useMutation(api.torrents.file.post);
  const addTorrent = useMutation(api.torrents.post);
  const submission = useModalSubmission(done, close);
  const form = useForm({
    initialInput: {
      destinationId:
        data.destinations.find((item) => item.id === modal.destinationId)?.id ?? "default",
      file: null,
      paused: false,
      source: "",
      trackers: "",
    },
    schema: addTorrentFormSchema,
  });
  const destinationField = useField(form, { path: ["destinationId"] });
  const fileField = useField(form, { path: ["file"] });
  const sourceField = useField(form, { path: ["source"] });
  const pausedField = useField(form, { path: ["paused"] });
  const trackersField = useField(form, { path: ["trackers"] });
  const busy = form.isSubmitting;
  const file = fileField.input ?? null;
  const destinationId = destinationField.input ?? "default";
  const submit = submission.submit(async () => {
    const result = file
      ? await upload.mutateAsync({
          destinationId,
          file,
          paused: pausedField.input ? "true" : "false",
          trackers: trackersField.input ?? "",
        })
      : await addTorrent.mutateAsync({
          destinationId,
          paused: pausedField.input === true,
          source: sourceField.input?.trim() ?? "",
          trackers: trackerLines(trackersField.input ?? ""),
        });
    if (!(result && "id" in result)) {
      throw new Error("Unable to add the torrent");
    }
    playSoundCue("added");
    return { destinationId, id: result.id };
  });
  return (
    <ModalForm
      className="*:data-[slot=field-group]:gap-4"
      close={close}
      description="Drop a file or paste a link to get started."
      error={submission.error}
      footer={
        <Button disabled={busy} onClick={reuse} type="button" variant="ghost">
          Reuse existing files
        </Button>
      }
      form={form}
      label="Add torrent"
      submit={submit}
      title="Add a torrent"
    >
      <TorrentFileInput
        disabled={busy}
        file={file}
        onChange={(next) => {
          fileField.onChange(next);
          if (next) {
            sourceField.onChange("");
          }
        }}
        onError={submission.setError}
      />
      <div className="text-muted-foreground before:bg-border after:bg-border flex items-center gap-3 text-[10px] before:h-px before:flex-1 after:h-px after:flex-1">
        <span>or use a link</span>
      </div>
      <Field>
        <FieldLabel htmlFor="torrent-source">Magnet link or URL</FieldLabel>
        <InputGroup>
          <InputGroupAddon>
            <LinkIcon />
          </InputGroupAddon>
          <InputGroupInput
            disabled={Boolean(file) || busy}
            {...sourceField.props}
            aria-invalid={Boolean(sourceField.errors)}
            id="torrent-source"
            onChange={(event) => sourceField.onChange(event.target.value)}
            placeholder="Paste a magnet link or https://…"
            required={!file}
            spellCheck={false}
            value={sourceField.input ?? ""}
          />
        </InputGroup>
      </Field>
      <TorrentAddOptions
        data={data}
        destination={{ ...destinationField }}
        disabled={busy}
        ids={{
          destination: "torrent-destination",
          paused: "torrent-paused",
          trackers: "extra-trackers",
        }}
        paused={{ ...pausedField }}
        trackers={{ ...trackersField }}
      />
    </ModalForm>
  );
}
