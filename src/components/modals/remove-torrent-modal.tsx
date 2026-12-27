import { useField, useForm } from "@formisch/react";
import { useAtomValue } from "jotai";

import { removeTorrentFormSchema } from "../../api/modules/torrents/model";
import { torrentCount } from "../../lib/bulk-report";
import { playSoundCue } from "../../lib/sound-cues";
import { sessionAtom } from "../../state/workspace";
import { Alert, AlertDescription } from "../ui/alert";
import { Checkbox } from "../ui/checkbox";
import { Field, FieldContent, FieldDescription, FieldLabel } from "../ui/field";
import type { OperationProps } from "./modal-form";
import { ModalForm } from "./modal-form";
import { TorrentNames } from "./torrent-names";
import { useBulkSubmission } from "./use-bulk-submission";

export function RemoveTorrentModal({ modal, close, data, done }: OperationProps<"remove">) {
  const mayDelete = useAtomValue(sessionAtom)?.capabilities.deleteFiles === true;
  const submission = useBulkSubmission({ close, data, done }, modal.torrents);
  const { torrents } = submission;
  const form = useForm({ initialInput: { removeFiles: false }, schema: removeTorrentFormSchema });
  const field = useField(form, { path: ["removeFiles"] });
  const count = torrentCount(torrents.length);
  const several = modal.torrents.length > 1;
  const deleteFiles = field.input === true;
  const held =
    !several && torrents[0]?.storageIssue?.kind === "unfinished-operation" ? torrents[0] : null;
  const submit = submission.submit(
    () => ({
      action: "remove",
      deleteFiles,
      torrents: torrents.map(({ addedAt, id }) => ({ addedAt, id })),
    }),
    () => playSoundCue("removed"),
  );
  const scope = several ? `Remove ${count}` : "Remove";
  return (
    <ModalForm
      close={close}
      description="Files remain on disk unless you choose to delete them."
      error={submission.error}
      failures={submission.failures}
      form={form}
      label={deleteFiles ? `${scope} and delete files` : scope}
      submit={submit}
      title={several ? `Remove ${count}` : "Remove torrent"}
      variant="destructive"
    >
      {several ? (
        <TorrentNames torrents={torrents} />
      ) : (
        <p className="wrap-anywhere">
          Remove <strong>{modal.torrents[0]?.name}</strong> from Tofu?
        </p>
      )}
      {held ? (
        <>
          <p>A file operation is not finished for this torrent, so all of its files are kept.</p>
          <p>{held.error}</p>
        </>
      ) : (
        <Field data-disabled={!mayDelete} orientation="horizontal">
          <Checkbox
            checked={deleteFiles}
            disabled={form.isSubmitting || !mayDelete}
            id="remove-files"
            onCheckedChange={(value) => field.onChange(value === true)}
          />
          <FieldContent>
            <FieldLabel htmlFor="remove-files">
              {several
                ? `Also delete the downloaded files of ${count}`
                : "Also delete downloaded files"}
            </FieldLabel>
            {mayDelete ? null : (
              <FieldDescription>This device is not allowed to delete files.</FieldDescription>
            )}
          </FieldContent>
        </Field>
      )}
      {deleteFiles ? (
        <Alert variant="destructive">
          <AlertDescription>
            {several
              ? `The files of ${count} will be permanently deleted.`
              : "Deleting these files is permanent."}
          </AlertDescription>
        </Alert>
      ) : null}
    </ModalForm>
  );
}
