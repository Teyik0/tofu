import { useField, useForm } from "@formisch/react";
import * as v from "valibot";

import { bulkTagsFormSchema } from "../../api/modules/torrents/model";
import { useBulkAction } from "../../hooks/use-bulk-action";
import { describeFailures, torrentCount } from "../../lib/bulk-report";
import { Field, FieldDescription, FieldLabel } from "../ui/field";
import { Input } from "../ui/input";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import type { OperationProps } from "./modal-form";
import { ModalForm, useModalSubmission } from "./modal-form";
import { TorrentNames } from "./torrent-names";

export function TagsModal({ modal, close, done }: OperationProps<"tags">) {
  const { torrents } = modal;
  const runBulk = useBulkAction();
  const submission = useModalSubmission(done, close);
  const form = useForm({ initialInput: { add: "", remove: [] }, schema: bulkTagsFormSchema });
  const add = useField(form, { path: ["add"] });
  const remove = useField(form, { path: ["remove"] });
  const uses = new Map<string, number>();
  for (const tag of torrents.flatMap((torrent) => torrent.tags)) {
    uses.set(tag, (uses.get(tag) ?? 0) + 1);
  }
  const used = [...uses].toSorted(([a], [b]) => a.localeCompare(b, "en-US"));
  const submit = submission.submit(async () => {
    const failed = await runBulk(
      {
        action: "tags",
        add: v.parse(bulkTagsFormSchema.entries.add, add.input ?? ""),
        ids: torrents.map((torrent) => torrent.id),
        remove: (remove.input ?? []).filter((tag) => tag !== undefined),
      },
      torrents,
    );
    if (failed) {
      throw new Error(describeFailures(failed));
    }
    return { destinationId: null, id: null };
  });
  return (
    <ModalForm
      close={close}
      description="Other tags stay as they are on each torrent."
      error={submission.error}
      form={form}
      label="Save tags"
      submit={submit}
      title={`Edit tags of ${torrentCount(torrents.length)}`}
    >
      <TorrentNames torrents={torrents} />
      <Field data-invalid={Boolean(add.errors)}>
        <FieldLabel htmlFor="tags-add">Add tags</FieldLabel>
        <Input
          {...add.props}
          aria-invalid={Boolean(add.errors)}
          id="tags-add"
          maxLength={4222}
          onChange={(event) => add.onChange(event.target.value)}
          placeholder="favorites, watch later"
          value={add.input ?? ""}
        />
        <FieldDescription>Separate tags with commas.</FieldDescription>
      </Field>
      {used.length > 0 ? (
        <Field>
          <FieldLabel id="tags-remove-label">Remove tags</FieldLabel>
          <ToggleGroup
            aria-labelledby="tags-remove-label"
            className="flex-wrap"
            multiple
            onValueChange={(values) => remove.onChange(values)}
            size="sm"
            value={(remove.input ?? []).filter((tag) => tag !== undefined)}
            variant="outline"
          >
            {used.map(([tag, count]) => (
              <ToggleGroupItem
                className="aria-pressed:border-destructive aria-pressed:text-destructive aria-pressed:line-through"
                key={tag}
                value={tag}
              >
                {tag}
                <span className="text-muted-foreground font-mono text-[11px] tabular-nums">
                  {count}
                </span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Field>
      ) : null}
    </ModalForm>
  );
}
