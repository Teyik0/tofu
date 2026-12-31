import { useMutation } from "@teyik0/furin/client";
import { LoaderCircleIcon, Trash2Icon } from "lucide-react";

import type { Destination } from "../../api/modules/destinations/model";
import type { LiveState } from "../../api/modules/torrents/helpers/projection";
import { useAsyncAction } from "../../hooks/use-async-action";
import { api } from "../../lib/client";
import { useSeedingConfirmation } from "../seeding-confirmation";
import { Alert, AlertDescription } from "../ui/alert";
import { AlertDialogCancel, AlertDialogFooter } from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { ModalFrame } from "./modal-form";

/** Deletes a tab and returns the tab to show when the visible tab no longer exists. */
export function useDeleteDestination(active: string | null) {
  const remove = useMutation((id: string) => api.destinations({ id }).delete());
  const { confirmation, confirmSeeding } = useSeedingConfirmation();
  const deleteDestination = async (id: string) => {
    if (!(await confirmSeeding({ change: "delete-category", id }))) {
      return null;
    }
    const result = await remove.mutateAsync(id);
    if (!(result && "removed" in result)) {
      throw new Error("Unable to delete the tab");
    }
    return { next: active === id || active === result.removed ? "default" : null };
  };
  return { confirmation, deleteDestination };
}

export function DeleteDestinationModal({
  activeDestination,
  data,
  destination,
  cancel,
  close,
  done,
}: {
  activeDestination: string | null;
  data: LiveState;
  destination: Destination;
  cancel: () => void;
  close: () => void;
  done: (id: string | null, destinationId: string | null) => Promise<void>;
}) {
  const { confirmation, deleteDestination } = useDeleteDestination(activeDestination);
  const { busy, error, run } = useAsyncAction("Unable to delete the tab");
  const fallback = data.destinations.find((item) =>
    destination.id === "default" ? item.id !== "default" : item.id === "default",
  );
  const remove = () =>
    run(async () => {
      const deleted = await deleteDestination(destination.id);
      if (deleted) {
        await done(null, deleted.next);
        close();
      }
    });
  return (
    <ModalFrame
      close={() => {
        if (!busy) {
          cancel();
        }
      }}
      description={`Torrents, automation rules and AniList subscriptions will be reassigned to ${fallback?.name ?? "the default tab"}${destination.id === "default" ? ", which becomes the default tab" : ""}. Existing files stay in their current folders. The deleted category is cleared and its automatic folder management is disabled.`}
      remove
      title={`Delete tab ${destination.name}?`}
    >
      {confirmation}
      {error !== null && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <AlertDialogFooter>
        <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
        <Button disabled={busy} onClick={() => void remove()} type="button" variant="destructive">
          {busy ? (
            <LoaderCircleIcon className="animate-spin" data-icon="inline-start" />
          ) : (
            <Trash2Icon data-icon="inline-start" />
          )}
          {busy ? "Deleting…" : "Delete tab"}
        </Button>
      </AlertDialogFooter>
    </ModalFrame>
  );
}
