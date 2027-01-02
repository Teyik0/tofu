import { Form } from "@formisch/react";
import { CheckIcon, LoaderCircleIcon, Trash2Icon } from "lucide-react";

import { Alert, AlertDescription } from "../../components/ui/alert";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { AniListListAside, AniListListFields } from "./-list-editor-fields";
import type { AniListListEditorProps } from "./-use-list-editor";
import { useAniListListEditor } from "./-use-list-editor";

export function AniListListEditor({
  editor,
  media,
  busy,
  action,
  saved,
  removed,
}: AniListListEditorProps) {
  const model = useAniListListEditor({ editor, media, saved });
  const { saveState, confirmDelete, setConfirmDelete, validationError } = model;
  // An edit that fails validation is not saved, even when the previous save succeeded.
  const status = validationError && saveState.status === "saved" ? "idle" : saveState.status;
  return (
    <>
      <Form
        className="flex flex-col gap-7 [--panel-shadow:transparent] [--panel:var(--background)]"
        of={model.form}
        onSubmit={model.save}
      >
        <ErrorAlert message={validationError} variant="destructive" />
        <div
          className="grid grid-cols-[minmax(0,1fr)_220px] items-start gap-x-10 gap-y-8 max-[900px]:grid-cols-[minmax(0,1fr)]"
          ref={model.flushRef}
        >
          <AniListListFields busy={busy} editor={editor} media={media} model={model} />
          <AniListListAside busy={busy} editor={editor} model={model} />
        </div>
        <div
          className="flex items-center justify-between gap-4 data-[empty=true]:hidden"
          data-empty={!editor.entry && status === "idle"}
        >
          {editor.entry ? (
            <Button
              className="text-muted-foreground hover:bg-muted hover:text-destructive dark:hover:bg-muted"
              disabled={busy}
              onClick={() => setConfirmDelete(true)}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Trash2Icon data-icon="inline-start" />
              Remove from list
            </Button>
          ) : (
            <span />
          )}
          <p
            className="text-muted-foreground data-[status=failed]:text-destructive data-[status=saved]:text-primary flex items-center gap-2 text-[12px] [&_svg]:size-3.5"
            data-status={status}
            role="status"
          >
            {status === "saving" ? (
              <>
                <LoaderCircleIcon aria-hidden="true" className="motion-safe:animate-spin" />
                Saving to AniList…
              </>
            ) : status === "saved" ? (
              <>
                <CheckIcon aria-hidden="true" />
                Saved to AniList
              </>
            ) : status === "failed" ? (
              <>
                {saveState.error}
                <Button
                  onClick={() => {
                    void model.commit();
                    void model.autosave.retry();
                  }}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  Retry
                </Button>
              </>
            ) : null}
          </p>
        </div>
      </Form>
      <AlertDialog onOpenChange={setConfirmDelete} open={confirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {media.title} from your list?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes your AniList entry and stops its Tofu automation. Downloaded files and
              torrents are kept.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <Button
              disabled={busy}
              onClick={() =>
                action(async () => {
                  await model.deleteEntry.mutateAsync();
                  setConfirmDelete(false);
                  await removed();
                })
              }
              variant="destructive"
            >
              Remove from AniList
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function AniListEditorUnavailable({
  authenticated,
  error,
  retry,
}: {
  authenticated: boolean;
  error: string | null;
  retry: () => void;
}) {
  return (
    <Alert>
      <AlertDescription>
        {authenticated
          ? (error ?? "Unable to load your AniList entry")
          : "Connect your AniList account in Plugins to edit your list and favourites."}
        {authenticated ? (
          <Button onClick={retry} size="sm" variant="outline">
            Retry
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

export function ErrorAlert({
  message,
  variant,
}: {
  message: string | null | undefined;
  variant?: "destructive";
}) {
  return message ? (
    <Alert variant={variant}>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  ) : null;
}
