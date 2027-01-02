"use no memo";

import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { useCallback, useState } from "react";
import * as v from "valibot";

import type { Destination } from "../../api/modules/destinations/model";
import { destinationWithinRootSchema } from "../../api/modules/destinations/model";
import { api } from "../../lib/client";
import { errorMessage } from "../../lib/errors";
import { OptionSelect } from "../option-select";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import { Input } from "../ui/input";

/** A remote administrator selects an owner-approved root, never an absolute host path. */
export function BoundedDestination({
  destination,
  close,
  done,
}: {
  destination: Destination | null;
  close: () => void;
  done: (id: string | null, destinationId: string | null) => Promise<void>;
}) {
  const form = useForm({
    initialInput: { folder: "", name: destination?.name ?? "", rootId: "" },
    schema: v.pick(destinationWithinRootSchema, ["rootId", "name", "folder"]),
  });
  const { input: rootId = "", onChange: setRootId } = useField(form, { path: ["rootId"] });
  const nameField = useField(form, { path: ["name"] });
  const folderField = useField(form, { path: ["folder"] });
  const [roots, setRoots] = useState<
    NonNullable<Awaited<ReturnType<(typeof api)["storage-roots"]["get"]>>["data"]>
  >([]);
  const busy = form.isSubmitting;
  const [error, setError] = useState<string | null>(null);
  // The thread-name input anchors the load; the ref callback re-runs when the rootId setter changes.
  const loadRoots = useCallback(() => {
    let disposed = false;
    const load = async () => {
      const { data, error: failure } = await api["storage-roots"].get();
      if (disposed) {
        return;
      }
      if (failure) {
        setError(errorMessage(failure, "Unable to read the server's storage locations"));
        return;
      }
      setRoots(data);
      setRootId(data[0]?.id ?? "");
    };
    void load();
    return () => {
      disposed = true;
    };
  }, [setRootId]);
  return (
    <Dialog
      onOpenChange={(open) => {
        if (!(open || busy)) {
          close();
        }
      }}
      open
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{destination ? "Edit thread" : "Create a thread"}</DialogTitle>
          <DialogDescription>
            Choose a storage location approved on the server. Host paths and watched folders are
            configured on the server itself.
          </DialogDescription>
        </DialogHeader>
        <Form
          className="flex flex-col gap-4"
          of={form}
          onSubmit={async (input) => {
            setError(null);
            const { data, error: failure } = await api.destinations["within-root"].post({
              folder: input.folder,
              id: destination?.id,
              name: input.name,
              rootId: input.rootId,
            });
            if (failure) {
              setError(errorMessage(failure, "Unable to save this thread"));
              return;
            }
            await done(null, data.id);
            close();
          }}
        >
          <Field data-invalid={Boolean(nameField.errors)}>
            <FieldLabel htmlFor="bounded-name">Thread name</FieldLabel>
            <Input
              {...nameField.props}
              aria-invalid={Boolean(nameField.errors)}
              disabled={busy}
              id="bounded-name"
              onChange={(event) => nameField.onChange(event.target.value)}
              ref={loadRoots}
              required
              value={nameField.input ?? ""}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="bounded-root">Storage location</FieldLabel>
            <OptionSelect
              disabled={busy}
              id="bounded-root"
              onValueChange={setRootId}
              options={roots.map((root) => ({ label: root.name, value: root.id }))}
              value={rootId}
            />
          </Field>
          <Field data-invalid={Boolean(folderField.errors)}>
            <FieldLabel htmlFor="bounded-folder">Folder within this location</FieldLabel>
            <Input
              {...folderField.props}
              aria-invalid={Boolean(folderField.errors)}
              disabled={busy}
              id="bounded-folder"
              onChange={(event) => folderField.onChange(event.target.value)}
              placeholder="Anime / Summer"
              value={folderField.input ?? ""}
            />
            <FieldDescription>
              Automatically managed torrents follow this category's folder. Manually managed
              downloads stay in their current folders.
            </FieldDescription>
          </Field>
          {error || getDeepError(form) ? (
            <Alert variant="destructive">
              <AlertDescription>{error ?? getDeepError(form)}</AlertDescription>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button disabled={busy} onClick={close} type="button" variant="outline">
              Cancel
            </Button>
            <Button disabled={busy || !rootId || !nameField.input?.trim()} type="submit">
              {busy ? "Saving…" : "Save thread"}
            </Button>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
