"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";

import { removeTorrentFormSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { playSoundCue } from "../../lib/sound-cues";
import { Alert, AlertDescription } from "../ui/alert";
import { Checkbox } from "../ui/checkbox";
import { Field, FieldLabel } from "../ui/field";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";

export function RemoveTorrentModal({ modal, close, done }: OperationProps<"remove">) {
  const remove = useMutation((deleteFiles: boolean) =>
    api.torrents({ id: modal.torrent.id }).delete({ deleteFiles }),
  );
  const submission = useModalSubmission(done, close);
  const form = useForm({ initialInput: { removeFiles: false }, schema: removeTorrentFormSchema });
  const field = useField(form, { path: ["removeFiles"] });
  const submit = submission.submit(async () => {
    await remove.mutateAsync(field.input === true);
    playSoundCue("removed");
    return { destinationId: null, id: null };
  });
  return (
    <ModalForm
      close={close}
      description="Files remain on disk unless you choose to delete them."
      error={submission.error}
      form={form}
      label="Remove"
      submit={submit}
      title="Remove torrent"
      variant="destructive"
    >
      <p>
        Remove <strong>{modal.torrent.name}</strong> from Tofu?
      </p>
      {modal.torrent.storageIssue?.kind === "unfinished-operation" ? (
        <>
          <p>A file operation is not finished for this torrent, so all of its files are kept.</p>
          <p>{modal.torrent.error}</p>
        </>
      ) : (
        <Field orientation="horizontal">
          <Checkbox
            checked={field.input === true}
            disabled={form.isSubmitting}
            id="remove-files"
            onCheckedChange={(value) => field.onChange(value === true)}
          />
          <FieldLabel htmlFor="remove-files">Also delete downloaded files</FieldLabel>
        </Field>
      )}
      {field.input ? (
        <Alert variant="destructive">
          <AlertDescription>Deleting these files is permanent.</AlertDescription>
        </Alert>
      ) : null}
    </ModalForm>
  );
}
