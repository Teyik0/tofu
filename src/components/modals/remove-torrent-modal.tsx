"use no memo";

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
  const held = torrents.filter(({ storageIssue }) => storageIssue?.kind === "unfinished-operation");
  const deletable = torrents.filter((torrent) => !held.includes(torrent));
  const deleteFiles = field.input === true && deletable.length > 0;
  const submit = submission.submit(
    () =>
      [
        { deleteFiles: false, removed: deleteFiles ? held : torrents },
        { deleteFiles: true, removed: deleteFiles ? deletable : [] },
      ].flatMap(({ removed, ...choice }) =>
        removed.length > 0
          ? {
              ...choice,
              action: "remove" as const,
              torrents: removed.map(({ addedAt, id }) => ({ addedAt, id })),
            }
          : [],
      ),
    () => playSoundCue("removed"),
  );
  const scope = several ? `Remove ${count}` : "Remove";
  const deletion =
    several && held.length > 0 ? `delete the files of ${deletable.length}` : "delete files";
  return (
    <ModalForm
      close={close}
      description="Files remain on disk unless you choose to delete them."
      error={submission.error}
      failures={submission.failures}
      form={form}
      label={deleteFiles ? `${scope} and ${deletion}` : scope}
      submit={submit}
      title={several ? `Remove ${count}` : "Remove torrent"}
      variant="destructive"
    >
      {several ? (
        <TorrentNames kept={held} torrents={[...held, ...deletable]} />
      ) : (
        <p className="wrap-anywhere">
          Remove <strong>{modal.torrents[0]?.name}</strong> from Tofu?
        </p>
      )}
      {held.length > 0 ? (
        <p>
          An interrupted file operation is not finished for{" "}
          {several ? torrentCount(held.length) : "this torrent"}, so all of{" "}
          {held.length === 1 ? "its files are kept. Its" : "their files are kept. Their"} details
          list the files to check.
        </p>
      ) : null}
      {deletable.length > 0 ? (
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
                ? `Also delete the downloaded files of ${torrentCount(deletable.length)}`
                : "Also delete downloaded files"}
            </FieldLabel>
            {mayDelete ? null : (
              <FieldDescription>This device is not allowed to delete files.</FieldDescription>
            )}
          </FieldContent>
        </Field>
      ) : null}
      {deleteFiles ? (
        <Alert variant="destructive">
          <AlertDescription>
            {several
              ? `The files of ${torrentCount(deletable.length)} will be permanently deleted.`
              : "Deleting these files is permanent."}
          </AlertDescription>
        </Alert>
      ) : null}
    </ModalForm>
  );
}
