"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";

import { openTorrentFormSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { playSoundCue } from "../../lib/sound-cues";
import { bytes } from "../format";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";
import { TorrentAddOptions, trackerLines } from "./torrent-fields";

export function OpenTorrentModal({ modal, data, close, done }: OperationProps<"open">) {
  const { torrent } = modal;
  const accept = useMutation(
    (body: { destinationId: string; paused: boolean; trackers: string[] }) =>
      api.desktop.openings({ id: torrent.id }).post(body),
  );
  const dismiss = useMutation(() => api.desktop.openings({ id: torrent.id }).delete());
  const submission = useModalSubmission(done, close);
  const form = useForm({
    initialInput: {
      destinationId:
        data.destinations.find((item) => item.id === torrent.destinationId)?.id ?? "default",
      paused: false,
      trackers: "",
    },
    schema: openTorrentFormSchema,
  });
  const destinationField = useField(form, { path: ["destinationId"] });
  const pausedField = useField(form, { path: ["paused"] });
  const trackersField = useField(form, { path: ["trackers"] });
  const busy = form.isSubmitting;
  const destinationId = destinationField.input ?? "default";
  const submit = submission.submit(async () => {
    const result = await accept.mutateAsync({
      destinationId,
      paused: pausedField.input === true,
      trackers: trackerLines(trackersField.input ?? ""),
    });
    if (!(result && "id" in result)) {
      throw new Error("Unable to add the torrent");
    }
    playSoundCue("added");
    return { destinationId, id: result.id };
  });
  const cancel = async () => {
    close();
    try {
      await dismiss.mutateAsync();
    } catch {
      // The torrent was already added or dismissed from another window.
    }
  };
  const details = [
    torrent.length === null ? null : bytes(torrent.length),
    torrent.fileCount === null
      ? null
      : `${torrent.fileCount} file${torrent.fileCount > 1 ? "s" : ""}`,
  ].filter(Boolean);
  return (
    <ModalForm
      className="*:data-[slot=field-group]:gap-4"
      close={() => void cancel()}
      description="Choose where to download this torrent."
      error={submission.error}
      form={form}
      label="Download"
      submit={submit}
      title="Add a torrent"
    >
      <Field>
        <FieldLabel>Torrent</FieldLabel>
        <p className="font-medium break-all">{torrent.name}</p>
        <FieldDescription>
          {details.length ? details.join(" · ") : "Details appear once the metadata is received."}
        </FieldDescription>
      </Field>
      <TorrentAddOptions
        data={data}
        destination={{ ...destinationField }}
        disabled={busy}
        ids={{
          destination: "opened-torrent-destination",
          paused: "opened-torrent-paused",
          trackers: "opened-torrent-trackers",
        }}
        paused={{ ...pausedField }}
        trackers={{ ...trackersField }}
      />
    </ModalForm>
  );
}
