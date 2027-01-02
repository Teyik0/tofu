"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";

import { trackersFormSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import { Textarea } from "../ui/textarea";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";
import { trackerLines } from "./torrent-fields";

export function TrackersModal({ modal, data, close, done }: OperationProps<"trackers">) {
  const update = useMutation((urls: string[]) =>
    api.torrents({ id: modal.torrent.id }).trackers.put({ urls }),
  );
  const submission = useModalSubmission(done, close);
  const form = useForm({
    initialInput: {
      trackers: (data.detailHost?.id === modal.torrent.id ? data.detailHost.trackers : [])
        .map((item) => item.url)
        .join("\n"),
    },
    schema: trackersFormSchema,
  });
  const field = useField(form, { path: ["trackers"] });
  const submit = submission.submit(async () => {
    await update.mutateAsync(trackerLines(field.input ?? ""));
    return { destinationId: null, id: null };
  });
  return (
    <ModalForm
      close={close}
      description="Add, edit, or remove URLs. Downloaded files are preserved."
      error={submission.error}
      form={form}
      label="Save"
      submit={submit}
      title="Manage trackers"
    >
      <Field>
        <FieldLabel htmlFor="tracker-urls">Trackers · one URL per line</FieldLabel>
        <Textarea
          {...field.props}
          aria-invalid={Boolean(field.errors)}
          id="tracker-urls"
          onChange={(event) => field.onChange(event.target.value)}
          rows={8}
          spellCheck={false}
          value={field.input ?? ""}
        />
        <FieldDescription>HTTP, HTTPS, UDP, WS, and WSS protocols.</FieldDescription>
      </Field>
    </ModalForm>
  );
}
