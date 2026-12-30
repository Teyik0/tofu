import { Form, getDeepError, useField, useForm } from "@formisch/react";
import { useMutation } from "@teyik0/furin/client";
import * as v from "valibot";

import { tagListInputSchema, torrentOrganizationSchema } from "../../api/modules/torrents/model";
import type { DetailActionsProps } from "../../hooks/use-detail-actions";
import { useSeedingConfirmation } from "../../hooks/use-seeding-confirmation";
import { api } from "../../lib/client";
import { OptionSelect } from "../option-select";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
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
import { Switch } from "../ui/switch";

export function DetailOrganization({ torrent, data, busy, act }: Omit<DetailActionsProps, "open">) {
  const form = useForm({
    initialInput: {
      autoManaged: torrent.autoManaged,
      categoryId: torrent.categoryId ?? "none",
      tags: torrent.tags.join(", "),
    },
    schema: v.object({
      autoManaged: torrentOrganizationSchema.entries.autoManaged,
      categoryId: v.pipe(
        v.string(),
        v.transform((value) => (value === "none" ? null : value)),
        torrentOrganizationSchema.entries.categoryId,
      ),
      tags: tagListInputSchema,
    }),
  });
  const categoryId = useField(form, { path: ["categoryId"] });
  const autoManaged = useField(form, { path: ["autoManaged"] });
  const tagsField = useField(form, { path: ["tags"] });
  const { confirmSeeding } = useSeedingConfirmation();
  const save = useMutation(api.torrents({ id: torrent.id }).organization.put);
  return (
    <section className="py-1">
      <h3 className="text-[12.5px] font-[650]">Category and tags</h3>
      <Form
        className="mt-4"
        of={form}
        onSubmit={async (input) => {
          await act(torrent.id, async () => {
            if (input.categoryId !== torrent.categoryId) {
              await confirmSeeding({
                categoryId: input.categoryId,
                change: "move",
                ids: [torrent.id],
              });
            }
            await save.mutateAsync(input);
          });
        }}
      >
        <FieldSet disabled={busy}>
          <FieldLegend className="sr-only">Organization</FieldLegend>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={`category-${torrent.id}`}>Category</FieldLabel>
              <OptionSelect
                disabled={busy}
                id={`category-${torrent.id}`}
                onValueChange={categoryId.onChange}
                options={[
                  { label: "Uncategorized", value: "none" },
                  ...data.destinations.map((destination) => ({
                    label: destination.name,
                    value: destination.id,
                  })),
                ]}
                value={categoryId.input ?? ""}
              />
              <FieldDescription>
                Threads provide named categories and their download folders. Edit the thread to
                change its name or folder.
              </FieldDescription>
            </Field>
            <Field orientation="horizontal">
              <FieldContent>
                <FieldLabel htmlFor={`automatic-storage-${torrent.id}`}>
                  Automatic folder management
                </FieldLabel>
                <FieldDescription>
                  Move files to the category's folder and follow later folder changes. Uncategorized
                  torrents use Downloads. Turn this off to change the category while keeping the
                  current thread and files.
                </FieldDescription>
              </FieldContent>
              <Switch
                checked={autoManaged.input ?? false}
                id={`automatic-storage-${torrent.id}`}
                onCheckedChange={autoManaged.onChange}
              />
            </Field>
            <Field data-invalid={Boolean(tagsField.errors)}>
              <FieldLabel htmlFor={`tags-${torrent.id}`}>Tags</FieldLabel>
              <Input
                {...tagsField.props}
                aria-invalid={Boolean(tagsField.errors)}
                id={`tags-${torrent.id}`}
                maxLength={4222}
                onChange={(event) => tagsField.onChange(event.target.value)}
                placeholder="favorites, watch later"
                value={tagsField.input ?? ""}
              />
              <FieldDescription>
                Separate tags with commas. Up to 64 tags of 64 characters each. Remove a tag here to
                unassign it.
              </FieldDescription>
            </Field>
          </FieldGroup>
          {getDeepError(form) ? (
            <Alert variant="destructive">
              <AlertDescription>{getDeepError(form)}</AlertDescription>
            </Alert>
          ) : null}
          <Button className="mt-3" disabled={busy} size="sm" type="submit">
            Save organization
          </Button>
        </FieldSet>
      </Form>
    </section>
  );
}
