"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation, useQuery } from "@teyik0/furin/client";
import { useMemo } from "react";

import { renameTorrentSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { OptionSelect } from "../option-select";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import { Input } from "../ui/input";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";

export function RenameTorrentModal({ modal, close, done }: OperationProps<"rename">) {
  const endpoint = api.torrents({ id: modal.torrent.id });
  const { data: host } = useQuery(endpoint.host.get.live());
  const rename = useMutation(endpoint.rename.post);
  const submission = useModalSubmission(done, close);
  const form = useForm({
    initialInput: { name: modal.path.split("/").at(-1) ?? "", path: modal.path },
    schema: renameTorrentSchema,
  });
  const path = useField(form, { path: ["path"] });
  const name = useField(form, { path: ["name"] });
  const options = useMemo(() => {
    const paths = new Map([[modal.path, modal.path]]);
    for (const file of host?.files ?? []) {
      paths.set(file.path, file.path);
      const parts = file.path.split("/");
      for (let end = parts.length - 1; end > 0; end -= 1) {
        const directory = parts.slice(0, end).join("/");
        paths.set(directory, `${directory}/`);
      }
    }
    return [...paths]
      .sort(([a], [b]) => a.localeCompare(b, "en-US"))
      .map(([value, label]) => ({ label, value }));
  }, [host, modal.path]);
  const submit = submission.submit(async () => {
    await rename.mutateAsync({ name: name.input ?? "", path: path.input ?? "" });
    return { destinationId: null, id: null };
  });
  return (
    <ModalForm
      close={close}
      description="Renames the files on disk. The torrent and its data stay the same, and existing files are never overwritten."
      error={submission.error}
      form={form}
      label="Rename"
      pendingLabel="Renaming…"
      submit={submit}
      title="Rename"
    >
      {options.length > 1 ? (
        <Field>
          <FieldLabel htmlFor="rename-source">File or folder</FieldLabel>
          <OptionSelect
            disabled={form.isSubmitting}
            id="rename-source"
            onValueChange={(value) => {
              path.onChange(value);
              name.onChange(value.split("/").at(-1) ?? "");
            }}
            options={options}
            value={path.input ?? ""}
          />
        </Field>
      ) : null}
      <Field data-invalid={Boolean(name.errors)}>
        <FieldLabel htmlFor="rename-name">New name</FieldLabel>
        <Input
          {...name.props}
          aria-invalid={Boolean(name.errors)}
          disabled={form.isSubmitting}
          id="rename-name"
          maxLength={255}
          onChange={(event) => name.onChange(event.target.value)}
          required
          spellCheck={false}
          value={name.input ?? ""}
        />
        <FieldDescription>Transfers stop during the rename, then continue.</FieldDescription>
      </Field>
    </ModalForm>
  );
}
