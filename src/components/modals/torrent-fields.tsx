"use no memo";

import type { FieldStore } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { FolderIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { LiveState } from "../../api/modules/torrents/helpers/projection";
import type {
  destinationFormSchema,
  openTorrentFormSchema,
} from "../../api/modules/torrents/model";
import { api } from "../../lib/client";
import { errorMessage } from "../../lib/errors";
import { Checkbox } from "../ui/checkbox";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "../ui/input-group";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Textarea } from "../ui/textarea";

export function DestinationPicker({
  id,
  value,
  options,
  disabled,
  onChange,
  path,
}: {
  id: string;
  value: string;
  options: { id: string; name: string }[];
  disabled: boolean;
  onChange: (value: string) => void;
  path: string | undefined;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>Destination tab</FieldLabel>
      <Select
        disabled={disabled}
        items={options.map((item) => ({ label: item.name, value: item.id }))}
        onValueChange={(next) => {
          if (next !== null) {
            onChange(next);
          }
        }}
        value={value}
      >
        <SelectTrigger className="w-full" id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>
          <SelectGroup>
            {options.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {item.name}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      {value === "new" ? null : (
        <FieldDescription className="mt-[3px] max-w-[280px] truncate font-(family-name:--mono) text-[10.5px]/normal last:mt-[3px] nth-last-2:mt-[3px] max-md:max-w-[180px]">
          {path}
        </FieldDescription>
      )}
    </Field>
  );
}

export function TorrentAddOptions({
  data,
  destination,
  disabled,
  ids,
  paused,
  trackers,
}: {
  data: LiveState;
  destination: FieldStore<typeof openTorrentFormSchema, ["destinationId"]>;
  disabled: boolean;
  ids: { destination: string; paused: string; trackers: string };
  paused: FieldStore<typeof openTorrentFormSchema, ["paused"]>;
  trackers: FieldStore<typeof openTorrentFormSchema, ["trackers"]>;
}) {
  const destinationId = destination.input ?? "default";
  return (
    <>
      <DestinationPicker
        disabled={disabled}
        id={ids.destination}
        onChange={destination.onChange}
        options={data.destinations}
        path={data.host?.destinations.find((item) => item.id === destinationId)?.downloadPath}
        value={destinationId}
      />
      <details className="border-border border-t pt-3">
        <summary>Additional trackers</summary>
        <Field className="mt-3">
          <FieldLabel htmlFor={ids.trackers}>One URL per line</FieldLabel>
          <Textarea
            {...trackers.props}
            aria-invalid={Boolean(trackers.errors)}
            id={ids.trackers}
            onChange={(event) => trackers.onChange(event.target.value)}
            rows={3}
            value={trackers.input ?? ""}
          />
        </Field>
      </details>
      <Field orientation="horizontal">
        <Checkbox
          checked={paused.input === true}
          disabled={disabled}
          id={ids.paused}
          onCheckedChange={(value) => paused.onChange(value === true)}
        />
        <FieldLabel htmlFor={ids.paused}>Add paused</FieldLabel>
      </Field>
    </>
  );
}

export function DestinationFields({
  name,
  path,
  busy,
  hostNative,
  onError,
  description,
  children,
}: {
  name: FieldStore<typeof destinationFormSchema, ["name"]>;
  path: FieldStore<typeof destinationFormSchema, ["path"]>;
  busy: boolean;
  /** The host's own window can browse folders with its native dialog. */
  hostNative: boolean;
  onError: (message: string) => void;
  description: string;
  children?: ReactNode;
}) {
  const directory = useMutation(api.directory.post);
  const browse = async () => {
    try {
      const result = await directory.mutateAsync();
      if (result && "path" in result && result.path) {
        path.onChange(result.path);
      }
    } catch (cause) {
      onError(errorMessage(cause, "Unable to open the folder"));
    }
  };
  return (
    <>
      <Field data-invalid={Boolean(name.errors)}>
        <FieldLabel htmlFor="destination-name">Tab name</FieldLabel>
        <Input
          disabled={busy}
          {...name.props}
          aria-invalid={Boolean(name.errors)}
          id="destination-name"
          maxLength={80}
          onChange={(event) => name.onChange(event.target.value)}
          required
          value={name.input ?? ""}
        />
      </Field>
      {children}
      <Field data-invalid={Boolean(path.errors)}>
        <FieldLabel htmlFor="destination-path">Download folder</FieldLabel>
        <InputGroup>
          <InputGroupInput
            disabled={busy}
            {...path.props}
            aria-invalid={Boolean(path.errors)}
            id="destination-path"
            onChange={(event) => path.onChange(event.target.value)}
            required
            value={path.input ?? ""}
          />
          {hostNative ? (
            <InputGroupAddon align="inline-end">
              <InputGroupButton disabled={busy} onClick={() => void browse()} type="button">
                <FolderIcon />
                Browse
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        <FieldDescription>{description}</FieldDescription>
      </Field>
    </>
  );
}

export const futureFolderDescription =
  "This folder applies to future additions. Existing files stay in their current location.";

export function trackerLines(text: string) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}
