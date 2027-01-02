import * as v from "valibot";

import { pathRowClass } from "../-settings-row";
import type { HostState } from "../../../api/modules/torrents/helpers/projection";
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "../../../components/ui/field";
import { Input } from "../../../components/ui/input";
import { useAutosaveField } from "../../../hooks/use-autosave-field";
import type { useSettingsAction } from "../../../hooks/use-settings-action";

const incompletePathSchema = v.pipe(
  v.string(),
  v.maxLength(4096),
  v.transform((value) => value.trim() || null),
);

export function IncompleteFolder({
  disabled,
  save,
  settings,
}: {
  disabled: boolean;
  save: ReturnType<typeof useSettingsAction>["saveSettings"];
  settings: HostState["settings"];
}) {
  const { error, field, onBlur } = useAutosaveField(
    incompletePathSchema,
    settings.incompletePath ?? "",
    async (incompletePath) => {
      const saved = await save({ incompletePath });
      return saved.incompletePath ?? "";
    },
  );
  return (
    <Field className={pathRowClass} data-invalid={error !== null}>
      <FieldContent>
        <FieldLabel htmlFor="incomplete-path">Folder for incomplete downloads</FieldLabel>
        <FieldDescription id="incomplete-folder-description">
          New downloads stay here until they finish, then move to their download folder and keep
          seeding. Leave empty to download directly to the final folder. Each tab can override this,
          and current downloads do not move.
        </FieldDescription>
      </FieldContent>
      <Input
        aria-describedby="incomplete-folder-description"
        className="w-full!"
        disabled={disabled}
        {...field.props}
        aria-invalid={error !== null}
        id="incomplete-path"
        onBlur={onBlur}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.currentTarget.blur();
          }
        }}
        placeholder="Off"
        spellCheck={false}
        value={field.input ?? ""}
      />
      <FieldError>{error}</FieldError>
    </Field>
  );
}
