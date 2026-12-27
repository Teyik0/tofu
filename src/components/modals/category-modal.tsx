import { useField, useForm } from "@formisch/react";

import { categoryFormSchema } from "../../api/modules/torrents/model";
import { useBulkAction } from "../../hooks/use-bulk-action";
import { describeFailures, torrentCount } from "../../lib/bulk-report";
import { OptionSelect } from "../option-select";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";
import { TorrentNames } from "./torrent-names";

const UNCATEGORIZED = "none";

export function CategoryModal({ modal, close, data, done }: OperationProps<"category">) {
  const { torrents } = modal;
  const runBulk = useBulkAction();
  const submission = useModalSubmission(done, close);
  const form = useForm({
    initialInput: { categoryId: torrents[0]?.categoryId ?? UNCATEGORIZED },
    schema: categoryFormSchema,
  });
  const field = useField(form, { path: ["categoryId"] });
  const chosen = field.input ?? UNCATEGORIZED;
  const categoryId = chosen === UNCATEGORIZED ? null : chosen;
  const folder = categoryId ?? "default";
  const moving = torrents.filter(
    (torrent) => torrent.autoManaged && torrent.destinationId !== folder,
  ).length;
  const staying = torrents.length - moving;
  const submit = submission.submit(async () => {
    const failed = await runBulk(
      {
        action: "category",
        categoryId,
        ids: torrents.map((torrent) => torrent.id),
      },
      torrents,
    );
    if (failed) {
      throw new Error(describeFailures(failed));
    }
    return { destinationId: null, id: null };
  });
  return (
    <ModalForm
      close={close}
      description="Files move only for torrents with automatic folders."
      error={submission.error}
      form={form}
      label={moving > 0 ? `Move ${torrentCount(moving)}` : "Change category"}
      submit={submit}
      title={`Change category of ${torrentCount(torrents.length)}`}
    >
      <TorrentNames torrents={torrents} />
      <Field>
        <FieldLabel htmlFor="bulk-category">Category</FieldLabel>
        <OptionSelect
          ariaDescribedBy="bulk-category-effect"
          disabled={form.isSubmitting}
          id="bulk-category"
          onValueChange={(value) => field.onChange(value)}
          options={[
            { label: "Uncategorized", value: UNCATEGORIZED },
            ...data.destinations.map(({ id, name }) => ({ label: name, value: id })),
          ]}
          value={chosen}
        />
        <FieldDescription aria-live="polite" id="bulk-category-effect">
          {moving > 0 ? `The files of ${torrentCount(moving)} will move to its folder. ` : null}
          {staying > 0
            ? `${torrentCount(staying)} will only change category; ${staying === 1 ? "its" : "their"} files stay where they are.`
            : null}
        </FieldDescription>
      </Field>
    </ModalForm>
  );
}
