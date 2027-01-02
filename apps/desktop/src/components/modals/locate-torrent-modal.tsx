"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import { FolderIcon } from "lucide-react";

import { locateTorrentSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { errorMessage } from "../../lib/errors";
import { sessionAtom } from "../../state/workspace";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "../ui/input-group";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";

export function LocateTorrentModal({ modal, data, close, done }: OperationProps<"locate">) {
  const hostNative = useAtomValue(sessionAtom)?.capabilities.hostNative === true;
  const locate = useMutation((downloadPath: string) =>
    api.torrents({ id: modal.torrent.id }).locate.post({ downloadPath }),
  );
  const directory = useMutation(api.directory.post);
  const submission = useModalSubmission(done, close);
  const form = useForm({
    initialInput: {
      downloadPath: data.detailHost?.id === modal.torrent.id ? data.detailHost.savePath : "",
    },
    schema: locateTorrentSchema,
  });
  const field = useField(form, { path: ["downloadPath"] });
  const submit = submission.submit(async () => {
    await locate.mutateAsync(field.input?.trim() ?? "");
    return { destinationId: null, id: modal.torrent.id };
  });
  const browse = async () => {
    try {
      const result = await directory.mutateAsync();
      if (result && "path" in result && result.path) {
        field.onChange(result.path);
      }
    } catch (cause) {
      submission.setError(errorMessage(cause, "Unable to open the folder"));
    }
  };
  return (
    <ModalForm
      close={close}
      description="Choose the existing folder containing this torrent's files. Tofu verifies the data without moving files. Missing or invalid pieces require an explicit repair."
      error={submission.error}
      form={form}
      label="Verify folder"
      pendingLabel="Verifying…"
      submit={submit}
      title="Locate files"
    >
      <Field data-invalid={Boolean(field.errors)}>
        <FieldLabel htmlFor="locate-folder">Folder containing torrent files</FieldLabel>
        <InputGroup>
          <InputGroupInput
            {...field.props}
            aria-invalid={Boolean(field.errors)}
            disabled={form.isSubmitting}
            id="locate-folder"
            onChange={(event) => field.onChange(event.target.value)}
            required
            value={field.input ?? ""}
          />
          {hostNative && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                aria-label="Browse for folder"
                disabled={form.isSubmitting}
                onClick={() => void browse()}
                type="button"
                variant="ghost"
              >
                <FolderIcon />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        <FieldDescription>
          Keep the paths declared by the torrent inside this folder, such as{" "}
          {data.detailHost?.files[0]?.path ?? "the original file name"}.
        </FieldDescription>
      </Field>
    </ModalForm>
  );
}
