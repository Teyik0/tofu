import { useField, useForm } from "@formisch/react";
import { useAtomValue } from "jotai";

import { removeTorrentFormSchema } from "../../api/modules/torrents/model";
import { useBulkAction } from "../../hooks/use-bulk-action";
import { describeFailures, torrentCount } from "../../lib/bulk-report";
import { playSoundCue } from "../../lib/sound-cues";
import { sessionAtom } from "../../state/workspace";
import { Alert, AlertDescription } from "../ui/alert";
import { Checkbox } from "../ui/checkbox";
import { Field, FieldContent, FieldDescription, FieldLabel } from "../ui/field";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";
import { TorrentNames } from "./torrent-names";

export function RemoveTorrentModal({ modal, close, data, done }: OperationProps<"remove">) {
  const runBulk = useBulkAction();
  const mayDelete = useAtomValue(sessionAtom)?.capabilities.deleteFiles === true;
  const submission = useModalSubmission(done, close);
  const form = useForm({ initialInput: { removeFiles: false }, schema: removeTorrentFormSchema });
  const field = useField(form, { path: ["removeFiles"] });
  const present = new Set(data.torrents.map((torrent) => torrent.id));
  const torrents = modal.torrents.filter((torrent) => present.has(torrent.id));
  const count = torrentCount(torrents.length);
  const several = modal.torrents.length > 1;
  const deleteFiles = field.input === true;
  const submit = submission.submit(async () => {
    const ids = torrents.map((torrent) => torrent.id);
    if (ids.length > 0) {
      const failed = await runBulk({ action: "remove", deleteFiles, ids }, torrents);
      if (failed) {
        throw new Error(describeFailures(failed));
      }
      playSoundCue("removed");
    }
    return { destinationId: null, id: null };
  });
  const scope = several ? `Remove ${count}` : "Remove";
  return (
    <ModalForm
      close={close}
      description="Files remain on disk unless you choose to delete them."
      error={submission.error}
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
