"use no memo";

import { useField, useForm } from "@formisch/react";

import { categoryFormSchema } from "../../api/modules/torrents/model";
import { torrentCount } from "../../lib/bulk-report";
import { OptionSelect } from "../option-select";
import { useSeedingConfirmation } from "../seeding-confirmation";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import type { OperationProps } from "./modal-form";
import { ModalForm } from "./modal-form";
import { TorrentNames } from "./torrent-names";
import { useBulkSubmission } from "./use-bulk-submission";

const UNCATEGORIZED = "none";

export function CategoryModal({ modal, close, data, done }: OperationProps<"category">) {
  const submission = useBulkSubmission({ close, data, done }, modal.torrents);
  const { torrents } = submission;
  const form = useForm({
    initialInput: {
      categoryId:
        (modal.categoryId === undefined ? modal.torrents[0]?.categoryId : modal.categoryId) ??
        UNCATEGORIZED,
    },
    schema: categoryFormSchema,
  });
  const field = useField(form, { path: ["categoryId"] });
  const chosen = field.input ?? UNCATEGORIZED;
  const categoryId = chosen === UNCATEGORIZED ? null : chosen;
  const folder = categoryId ?? "default";
  const moving = torrents.filter(
    (torrent) => torrent.autoManaged && !torrent.folderIds.includes(folder),
  ).length;
  const staying = torrents.length - moving;
  const { confirmation, confirmSeeding } = useSeedingConfirmation();
  const submit = submission.submit(async () => {
    const ids = torrents.map((torrent) => torrent.id);
    const confirmed = await confirmSeeding({ categoryId, change: "move", ids });
    return confirmed ? { action: "category", categoryId, ids } : null;
  });
  return (
    <ModalForm
      close={close}
      description="Files move only for torrents with automatic folders."
      error={submission.error}
      failures={submission.failures}
      form={form}
      label={moving > 0 ? `Move ${torrentCount(moving)}` : "Change category"}
      submit={submit}
      title={`Change category of ${torrentCount(torrents.length)}`}
    >
      {confirmation}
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
