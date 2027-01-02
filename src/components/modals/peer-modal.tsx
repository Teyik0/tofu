"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";

import { peerFormSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { Field, FieldLabel } from "../ui/field";
import { Input } from "../ui/input";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";

export function PeerModal({ modal, close, done }: OperationProps<"peer">) {
  const add = useMutation((peer: string) =>
    api.torrents({ id: modal.torrent.id }).peers.post({ peer }),
  );
  const submission = useModalSubmission(done, close);
  const form = useForm({ initialInput: { source: "" }, schema: peerFormSchema });
  const field = useField(form, { path: ["source"] });
  const submit = submission.submit(async () => {
    await add.mutateAsync(field.input?.trim() ?? "");
    return { destinationId: null, id: null };
  });
  return (
    <ModalForm
      close={close}
      description="Connect directly to a known peer."
      error={submission.error}
      form={form}
      label="Save"
      submit={submit}
      title="Add a peer"
    >
      <Field>
        <FieldLabel htmlFor="peer-address">IP address or host and port</FieldLabel>
        <Input
          {...field.props}
          aria-invalid={Boolean(field.errors)}
          id="peer-address"
          onChange={(event) => field.onChange(event.target.value)}
          placeholder="192.168.1.10:51413"
          required
          value={field.input ?? ""}
        />
      </Field>
    </ModalForm>
  );
}
