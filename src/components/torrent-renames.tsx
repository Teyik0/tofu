import { Form, getDeepError, reset, useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import { useMemo } from "react";

import type { TorrentHostDetail } from "../api/modules/torrents/helpers/projection";
import { renameTorrentSchema } from "../api/modules/torrents/model";
import { api } from "../lib/client";
import { Alert, AlertDescription } from "./ui/alert";
import { Button } from "./ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "./ui/field";
import { Input } from "./ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";

export function TorrentRenames({
  host,
  busy,
  act,
}: {
  host: TorrentHostDetail;
  busy: boolean;
  act: (id: string, task: () => Promise<unknown>) => Promise<void>;
}) {
  // Large torrents would otherwise sort every path again on each keystroke in the name input.
  const items = useMemo(() => {
    const paths = new Map<string, string>();
    for (const file of host.files) {
      paths.set(file.path, file.path);
      const parts = file.path.split("/");
      for (let end = parts.length - 1; end > 0; end -= 1) {
        const directory = parts.slice(0, end).join("/");
        paths.set(directory, `${directory}/`);
      }
    }
    return [...paths]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([value, label]) => ({ label, value }));
  }, [host.files]);
  const form = useForm({ initialInput: { name: "", path: "" }, schema: renameTorrentSchema });
  const pathField = useField(form, { path: ["path"] });
  const nameField = useField(form, { path: ["name"] });
  const selected = pathField.input || null;
  const name = nameField.input ?? "";
  const error = getDeepError(form);
  const rename = useMutation(api.torrents({ id: host.id }).rename.post);
  return (
    <details className="mt-4">
      <summary className="hover:text-foreground cursor-pointer text-[12px] font-medium text-(--text-secondary)">
        Rename a file or folder
      </summary>
      <Form
        className="mt-4"
        of={form}
        onSubmit={async (input) => {
          await act(host.id, async () => {
            await rename.mutateAsync(input);
            reset(form);
          });
        }}
      >
        <FieldSet disabled={busy}>
          <FieldLegend className="sr-only">Rename torrent files</FieldLegend>
          <FieldDescription>
            Changes local names while preserving the original torrent and its data. Transfers stop
            during the rename. Existing files are never overwritten.
          </FieldDescription>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="rename-source">File or folder</FieldLabel>
              <Select
                items={items}
                onValueChange={(value) => {
                  pathField.onChange(value ?? "");
                  nameField.onChange(value?.split("/").at(-1) ?? "");
                }}
                value={selected}
              >
                <SelectTrigger id="rename-source">
                  <SelectValue placeholder="Choose a file or folder" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    {items.map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </Field>
            <Field data-invalid={Boolean(nameField.errors)}>
              <FieldLabel htmlFor="rename-name">New name</FieldLabel>
              <Input
                {...nameField.props}
                aria-invalid={Boolean(nameField.errors)}
                id="rename-name"
                maxLength={255}
                onChange={(event) => nameField.onChange(event.target.value)}
                required
                value={name}
              />
            </Field>
            {error ? (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            <Button
              className="self-start"
              disabled={busy || selected === null}
              size="sm"
              type="submit"
              variant="outline"
            >
              Rename
            </Button>
          </FieldGroup>
        </FieldSet>
      </Form>
    </details>
  );
}
