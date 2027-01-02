"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import { useState } from "react";

import { dropTorrentFormSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { playSoundCue } from "../../lib/sound-cues";
import { sessionAtom } from "../../state/workspace";
import { FieldDescription } from "../ui/field";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";
import { DestinationFields, DestinationPicker, futureFolderDescription } from "./torrent-fields";

export function DropTorrentModal({ modal, data, close, done }: OperationProps<"drop">) {
  const session = useAtomValue(sessionAtom);
  const hostNative = session?.capabilities.hostNative === true;
  const upload = useMutation(api.torrents.file.post);
  const createDestination = useMutation(api.destinations.post);
  const submission = useModalSubmission(done, close);
  const [files, setFiles] = useState(modal.files);
  const form = useForm({
    initialInput: {
      destinationId: "default",
      name: "",
      path: data.host?.settings.downloadPath ?? "",
    },
    schema: dropTorrentFormSchema,
  });
  const destination = useField(form, { path: ["destinationId"] });
  const name = useField(form, { path: ["name"] });
  const path = useField(form, { path: ["path"] });
  const busy = form.isSubmitting;
  const destinationId = destination.input ?? "default";
  const submit = submission.submit(async () => {
    let target = destinationId;
    if (target === "new") {
      const created = await createDestination.mutateAsync({
        downloadPath: path.input ?? "",
        name: name.input ?? "",
      });
      if (!(created && "id" in created)) {
        throw new Error("Unable to create the tab");
      }
      target = created.id;
      destination.onChange(target);
    }
    let selected: string | null = null;
    for (const file of files) {
      // biome-ignore lint/performance/noAwaitInLoops: Keep order and retry only files that have not been added.
      const result = await upload.mutateAsync({ destinationId: target, file, paused: "false" });
      if (!(result && "id" in result)) {
        throw new Error("Unable to add the torrent");
      }
      selected = result.id;
      setFiles((remaining) => remaining.filter((item) => item !== file));
    }
    playSoundCue("added");
    return { destinationId: target, id: selected };
  });
  return (
    <ModalForm
      close={close}
      description="Torrents will start immediately in the selected folder."
      error={submission.error}
      form={form}
      label="Download"
      submit={submit}
      title="Choose destination"
    >
      <FieldDescription>{files.map((file) => file.name).join(", ")}</FieldDescription>
      <DestinationPicker
        disabled={busy}
        id="drop-destination"
        onChange={destination.onChange}
        options={
          // Creating a tab is owner-only; administration devices pick an existing one.
          data.host && session?.capabilities.owner
            ? [...data.destinations, { id: "new", name: "Create a new tab…" }]
            : data.destinations
        }
        path={
          data.host?.destinations.find((item) => item.id === destinationId)?.downloadPath ??
          (data.host ? path.input : undefined)
        }
        value={destinationId}
      />
      {destinationId === "new" ? (
        <DestinationFields
          busy={busy}
          description={futureFolderDescription}
          hostNative={hostNative}
          name={{ ...name }}
          onError={submission.setError}
          path={{ ...path }}
        />
      ) : null}
    </ModalForm>
  );
}
