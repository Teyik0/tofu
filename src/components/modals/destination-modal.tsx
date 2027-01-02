"use no memo";

import { useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { useAtomValue } from "jotai";
import { Trash2Icon } from "lucide-react";
import { useState } from "react";
import * as v from "valibot";

import type { DestinationInput } from "../../api/modules/destinations/model";
import { destinationFormSchema, seedingRuleFormSchema } from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { sessionAtom } from "../../state/workspace";
import { BoundedDestination } from "../connections/storage-locations";
import { DestinationIconPicker } from "../destinations/destination-icon";
import { useSeedingConfirmation } from "../seeding-confirmation";
import { SeedingRuleFields, seedingRuleInput } from "../seeding-rule-fields";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "../ui/field";
import { Input } from "../ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { DeleteDestinationModal } from "./delete-destination-modal";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";
import { DestinationFields, futureFolderDescription } from "./torrent-fields";

export function DestinationModal(props: OperationProps<"destination">) {
  const session = useAtomValue(sessionAtom);
  return session?.capabilities.owner ? (
    <OwnerDestinationModal {...props} />
  ) : (
    <BoundedDestination
      close={props.close}
      destination={props.modal.destination}
      done={props.done}
    />
  );
}

function OwnerDestinationModal({
  activeDestination,
  modal: { destination },
  data,
  close,
  done,
}: OperationProps<"destination">) {
  const hostNative = useAtomValue(sessionAtom)?.capabilities.hostNative === true;
  const create = useMutation(api.destinations.post);
  const update = useMutation((id: string, body: DestinationInput) =>
    api.destinations({ id }).put(body),
  );
  const submission = useModalSubmission(done, close);
  let deleteTorrentFile: "inherit" | "always" | "never" = "inherit";
  if (destination?.deleteTorrentFileAfterAdd === true) {
    deleteTorrentFile = "always";
  } else if (destination?.deleteTorrentFileAfterAdd === false) {
    deleteTorrentFile = "never";
  }
  let incompleteMode: "inherit" | "direct" | "custom" = "inherit";
  if (destination?.incompletePath === "") {
    incompleteMode = "direct";
  } else if (destination?.incompletePath) {
    incompleteMode = "custom";
  }
  const form = useForm({
    initialInput: {
      autoAddTorrentFiles: destination ? destination.autoAddTorrentFilesSince !== null : false,
      deleteTorrentFile,
      destinationIcon: destination?.icon ?? "folder",
      incompleteMode,
      incompletePath: destination?.incompletePath ?? "",
      moveFiles: false,
      name: destination?.name ?? "",
      path: destination?.downloadPath ?? data.host?.settings.downloadPath ?? "",
      pinned: destination?.pinned ?? false,
      seeding: seedingRuleInput(destination?.seeding ?? null),
    },
    schema: destinationFormSchema,
  });
  const name = useField(form, { path: ["name"] });
  const path = useField(form, { path: ["path"] });
  const icon = useField(form, { path: ["destinationIcon"] });
  const pinned = useField(form, { path: ["pinned"] });
  const move = useField(form, { path: ["moveFiles"] });
  const autoAdd = useField(form, { path: ["autoAddTorrentFiles"] });
  const deleteFile = useField(form, { path: ["deleteTorrentFile"] });
  const incompleteChoice = useField(form, { path: ["incompleteMode"] });
  const incompletePath = useField(form, { path: ["incompletePath"] });
  const seeding = useField(form, { path: ["seeding"] });
  const { confirmation, confirmSeeding } = useSeedingConfirmation();
  const settings = data.host?.settings;
  const [deleting, setDeleting] = useState(false);
  const existing = destination
    ? data.torrents.filter((torrent) => torrent.destinationId === destination.id)
    : [];
  const offerMove = Boolean(
    destination && path.input !== destination.downloadPath && existing.length,
  );
  const checking = existing.find(
    (torrent) => torrent.status === "checking" || torrent.status === "moving",
  );
  const busy = form.isSubmitting;
  const submit = submission.submit(async () => {
    const body: DestinationInput = {
      autoAddTorrentFiles: autoAdd.input === true,
      deleteTorrentFileAfterAdd:
        deleteFile.input === "inherit" || deleteFile.input === undefined
          ? null
          : deleteFile.input === "always",
      downloadPath: path.input ?? "",
      icon: icon.input ?? "folder",
      incompletePath: { custom: incompletePath.input ?? "", direct: "", inherit: null }[
        incompleteChoice.input ?? "inherit"
      ],
      moveFiles: offerMove && move.input === true,
      name: name.input ?? "",
      pinned: pinned.input === true,
      seeding: v.parse(seedingRuleFormSchema, seeding.input),
    };
    if (
      destination &&
      body.seeding &&
      !(await confirmSeeding(
        { change: "category", id: destination.id, seeding: body.seeding },
        destination.name,
      ))
    ) {
      return null;
    }
    const result = destination
      ? await update.mutateAsync(destination.id, body)
      : await create.mutateAsync(body);
    if (!(result && "id" in result)) {
      throw new Error("Unable to save the tab");
    }
    return { destinationId: result.id, id: null };
  });
  if (deleting && destination) {
    return (
      <DeleteDestinationModal
        activeDestination={activeDestination}
        cancel={() => setDeleting(false)}
        close={close}
        data={data}
        destination={destination}
        done={done}
      />
    );
  }
  const deleteFileItems = [
    {
      label: `Use the global setting (${data.host?.settings.deleteTorrentFileAfterAdd ? "delete" : "keep"})`,
      value: "inherit",
    },
    { label: "Always delete", value: "always" },
    { label: "Always keep", value: "never" },
  ];
  const incompleteItems = [
    {
      label: `Use the global setting (${data.host?.settings.incompletePath ? "separate folder" : "off"})`,
      value: "inherit",
    },
    { label: "Download directly to this folder", value: "direct" },
    { label: "Use another folder", value: "custom" },
  ];
  const checkbox = (
    field: typeof pinned | typeof move | typeof autoAdd,
    id: string,
    label: string,
    description: string,
  ) => (
    <Field orientation="horizontal">
      <Checkbox
        checked={field.input === true}
        disabled={busy}
        id={id}
        onCheckedChange={(value) => field.onChange(value === true)}
      />
      <FieldContent>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <FieldDescription>{description}</FieldDescription>
      </FieldContent>
    </Field>
  );
  return (
    <ModalForm
      close={close}
      description="One tab, one folder. Multiple tabs can use the same folder."
      error={submission.error}
      footer={
        destination && data.destinations.length > 1 ? (
          <Button
            className="sm:mr-auto"
            disabled={busy}
            onClick={() => setDeleting(true)}
            type="button"
            variant="destructive"
          >
            <Trash2Icon data-icon="inline-start" />
            Delete tab
          </Button>
        ) : null
      }
      form={form}
      label={destination ? "Save" : "Create tab"}
      pendingLabel={offerMove && move.input ? "Moving files…" : undefined}
      submit={submit}
      title={destination ? "Edit tab" : "Create a tab"}
    >
      <DestinationFields
        busy={busy}
        description={
          offerMove && move.input
            ? "Downloads in this tab will use the new folder."
            : futureFolderDescription
        }
        hostNative={hostNative}
        name={{ ...name }}
        onError={submission.setError}
        path={{ ...path }}
      >
        {checkbox(
          pinned,
          "thread-pinned",
          "Pin thread",
          "Show this thread as an icon at the top of the sidebar.",
        )}
        <DestinationIconPicker
          disabled={busy}
          onChange={icon.onChange}
          value={icon.input ?? "folder"}
        />
      </DestinationFields>
      {checkbox(
        autoAdd,
        "thread-auto-add",
        "Add .torrent files from this folder",
        "New .torrent files saved in the download folder start downloading in this thread.",
      )}
      <Field>
        <FieldLabel htmlFor="thread-delete-torrent-file">.torrent file after adding</FieldLabel>
        <Select
          disabled={busy}
          items={deleteFileItems}
          onValueChange={(next) => {
            if (next === "inherit" || next === "always" || next === "never") {
              deleteFile.onChange(next);
            }
          }}
          value={deleteFile.input ?? "inherit"}
        >
          <SelectTrigger className="w-full" id="thread-delete-torrent-file">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>
            <SelectGroup>
              {deleteFileItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <FieldDescription>
          Applies to files opened from your file manager or added from this folder.
        </FieldDescription>
      </Field>
      <Field data-invalid={Boolean(incompletePath.errors)}>
        <FieldLabel htmlFor="thread-incomplete-mode">Incomplete downloads</FieldLabel>
        <Select
          disabled={busy}
          items={incompleteItems}
          onValueChange={(next) => {
            if (next === "inherit" || next === "direct" || next === "custom") {
              incompleteChoice.onChange(next);
            }
          }}
          value={incompleteChoice.input ?? "inherit"}
        >
          <SelectTrigger className="w-full" id="thread-incomplete-mode">
            <SelectValue />
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>
            <SelectGroup>
              {incompleteItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        {incompleteChoice.input === "custom" ? (
          <Input
            {...incompletePath.props}
            aria-invalid={Boolean(incompletePath.errors)}
            aria-label="Folder for incomplete downloads"
            disabled={busy}
            placeholder="/path/to/incomplete"
            value={incompletePath.input ?? ""}
          />
        ) : null}
        <FieldDescription>
          Finished downloads move to this tab&apos;s folder and keep seeding.
        </FieldDescription>
      </Field>
      {confirmation}
      <FieldSet>
        <FieldLegend>Seeding limits</FieldLegend>
        <FieldDescription>
          For the torrents of this tab. A torrent&apos;s own limits and its tracker&apos;s rule come
          first. Empty inherits; -1 is unlimited. Files are always kept.
        </FieldDescription>
        <FieldGroup>
          <SeedingRuleFields
            disabled={busy}
            id="thread"
            inherited={
              settings && {
                action: { from: "server", name: null, value: settings.seeding.action },
                inactiveMinutes: {
                  from: "server",
                  name: null,
                  value: settings.seeding.inactiveMinutes,
                },
                minutes: { from: "server", name: null, value: settings.seeding.minutes },
                ratio: { from: "server", name: null, value: settings.seeding.ratio },
              }
            }
            onChange={seeding.onChange}
            value={seeding.input}
          />
        </FieldGroup>
      </FieldSet>
      {offerMove ? (
        <>
          {checkbox(
            move,
            "move-files",
            "Move downloaded files",
            `${existing.length} torrent${existing.length > 1 ? "s" : ""} in this tab. Transfers will stop during the move and then resume; paused torrents will remain paused. Automatically managed torrents always follow this category's folder. This switch also moves manually managed torrents.`,
          )}
          {!busy && move.input && checking ? (
            <Alert variant="destructive">
              <AlertDescription>
                {checking.name} is undergoing{" "}
                {checking.status === "checking" ? "verification" : "move"}. Wait for completion
                before moving its files.
              </AlertDescription>
            </Alert>
          ) : null}
          {busy && move.input ? (
            <FieldDescription role="status">
              Moving files. This may take some time depending on their size.
            </FieldDescription>
          ) : null}
        </>
      ) : null}
    </ModalForm>
  );
}
