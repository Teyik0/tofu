import { StarIcon } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";

import { aniListStatusLabels } from "../../components/anilist/status";
import { OptionSelect } from "../../components/option-select";
import { Checkbox } from "../../components/ui/checkbox";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "../../components/ui/field";
import { Input } from "../../components/ui/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "../../components/ui/input-group";
import { Separator } from "../../components/ui/separator";
import { Textarea } from "../../components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "../../components/ui/toggle-group";
import { AniListDatePicker } from "./-date-picker";
import type { AniListListEditorProps, useAniListListEditor } from "./-use-list-editor";

const filterField =
  "min-w-0 gap-[10px] [&>label]:font-[650] [&>label]:text-(--text-secondary) [&>label]:text-[13px]";
const editorSurface =
  "min-h-[42px] w-full rounded-[6px] border-0 bg-(--panel) text-(--text-secondary) shadow-[0_4px_14px_var(--panel-shadow)] dark:bg-(--panel)";
const editorControl = `${editorSurface} px-[14px] disabled:bg-(--panel) focus-visible:shadow-none focus-visible:outline-2 focus-visible:outline-(--ring) focus-visible:outline-solid focus-visible:outline-offset-0 focus-visible:ring-0 invalid:outline-2 invalid:outline-(--destructive) invalid:outline-solid md:text-[14px]/5 dark:disabled:bg-(--panel)`;
const editorGroup = `${editorSurface} h-[42px] focus-within:shadow-none focus-within:outline-2 focus-within:outline-(--ring) focus-within:outline-solid focus-within:outline-offset-0 has-disabled:bg-(--panel) has-[[data-slot=input-group-control]:focus-visible]:ring-0 dark:has-disabled:bg-(--panel) has-[>[data-align=inline-end]]:[&>input]:pr-[14px]`;
const editorGroupInput =
  "h-[42px] px-[14px] invalid:outline-2 invalid:outline-(--destructive) invalid:outline-solid md:text-[14px]/5";
const fieldsGrid =
  "grid grid-cols-3 items-start gap-x-7 gap-y-[26px] max-[700px]:grid-cols-2 max-[700px]:gap-5 max-[480px]:grid-cols-1";
const scoreItem =
  "!rounded-[6px] h-[42px] flex-1 bg-transparent text-muted-foreground hover:bg-transparent hover:text-foreground aria-pressed:bg-transparent data-pressed:bg-transparent data-[filled=true]:text-(--anime-score-neutral) data-[state=on]:bg-transparent hover:data-[filled=true]:text-foreground data-[sentiment=negative]:data-pressed:text-(--anime-score-negative) data-[sentiment=neutral]:data-pressed:text-(--anime-score-neutral) data-[sentiment=positive]:data-pressed:text-(--anime-score-positive) data-[filled=true]:[&_svg]:fill-current [&_svg:not([class*='size-'])]:size-[22px] [&_svg]:[transition:color_120ms,transform_120ms] hover:[&_svg]:[transform:scale(1.12)]";
export const filterTrigger =
  "h-[42px] w-full min-w-0 justify-between rounded-[6px] border-0 bg-(--panel) px-[14px] py-0 font-medium text-(--text-secondary) shadow-[0_4px_14px_var(--panel-shadow)] hover:bg-(--panel) hover:text-foreground focus-visible:ring-0 data-placeholder:text-(--text-secondary) data-[size=default]:h-[42px] hover:data-placeholder:text-foreground dark:bg-(--panel) dark:hover:bg-(--panel) [&>span]:truncate [&_svg]:text-muted-foreground";
export const selectMenu =
  "min-w-[170px] max-h-[min(540px,var(--available-height))] w-(--anchor-width) rounded-[6px] bg-(--panel) p-[10px] text-(--text-secondary) shadow-[0_8px_24px_var(--panel-shadow)] ring-0 [--anilist-accent-foreground:var(--primary-foreground)] [--anilist-accent:var(--primary)] [--popover-foreground:var(--text-secondary)] [--popover:var(--panel)] [&_[data-highlighted]]:bg-background [&_[data-highlighted]]:text-(--anilist-accent) [&_[data-selected]]:bg-background [&_[data-selected]]:text-(--anilist-accent) [&_[data-slot=select-item-indicator]]:flex [&_[data-slot=select-item-indicator]]:size-[17px] [&_[data-slot=select-item-indicator]]:items-center [&_[data-slot=select-item-indicator]]:justify-center [&_[data-slot=select-item-indicator]]:rounded-full [&_[data-slot=select-item-indicator]]:bg-(--anilist-accent) [&_[data-slot=select-item-indicator]]:text-(--anilist-accent-foreground) [&_[data-slot=select-item]]:min-h-[38px] [&_[data-slot=select-item]]:rounded-[5px] [&_[data-slot=select-item]]:pr-7 [&_[data-slot=select-item]]:pl-3 [&_[data-slot=select-item]]:font-semibold [&_[data-slot=select-item]]:text-[14px] [&_[data-slot=select-item]_[data-slot=select-item-indicator]_svg]:size-3 [&_[data-slot=select-item]_[data-slot=select-item-indicator]_svg]:stroke-3";

function SuffixInput({
  suffix,
  ...props
}: ComponentProps<typeof InputGroupInput> & { suffix: ReactNode }) {
  return (
    <InputGroup className={editorGroup}>
      <InputGroupInput className={editorGroupInput} min={0} type="number" {...props} />
      <InputGroupAddon align="inline-end" className="pr-[14px]">
        <InputGroupText>/ {suffix}</InputGroupText>
      </InputGroupAddon>
    </InputGroup>
  );
}

export function AniListScoreField({
  model,
  busy,
}: Pick<AniListListEditorProps, "busy"> & { model: ReturnType<typeof useAniListListEditor> }) {
  const { values, edit, commit, change, format, scoreMaximum, scoreIcons } = model;
  return (
    <Field className={filterField}>
      <FieldLabel htmlFor="anime-list-score">Score</FieldLabel>
      {format === "POINT_3" || format === "POINT_5" ? (
        <ToggleGroup
          aria-label={`Score: ${values.score ? `${values.score} / ${scoreMaximum}` : "none"}. Select again to clear`}
          className={`${editorSurface} flex px-1.5`}
          disabled={busy}
          id="anime-list-score"
          onValueChange={(selected) => change({ score: Number(selected[0] ?? 0) })}
          spacing={0}
          value={values.score ? [String(values.score)] : []}
        >
          {format === "POINT_3"
            ? scoreIcons.map(({ value, label, sentiment, icon: Icon }) => (
                <ToggleGroupItem
                  aria-label={label}
                  className={scoreItem}
                  data-sentiment={sentiment}
                  key={value}
                  value={String(value)}
                >
                  <Icon />
                </ToggleGroupItem>
              ))
            : [1, 2, 3, 4, 5].map((score) => (
                <ToggleGroupItem
                  aria-label={`${score} star${score === 1 ? "" : "s"}`}
                  className={scoreItem}
                  data-filled={score <= (values.score ?? 0)}
                  key={score}
                  value={String(score)}
                >
                  <StarIcon />
                </ToggleGroupItem>
              ))}
        </ToggleGroup>
      ) : (
        <SuffixInput
          disabled={busy || format === null}
          id="anime-list-score"
          max={scoreMaximum}
          onBlur={commit}
          onChange={(event) => edit({ score: Number(event.target.value) })}
          placeholder="—"
          step={format === "POINT_10_DECIMAL" ? 0.1 : 1}
          suffix={format ? scoreMaximum : "—"}
          title={format ? undefined : "Scoring format unavailable"}
          value={values.score ?? ""}
        />
      )}
    </Field>
  );
}

export function AniListListFields({
  model,
  editor,
  media,
  busy,
}: Pick<AniListListEditorProps, "editor" | "media" | "busy"> & {
  model: ReturnType<typeof useAniListListEditor>;
}) {
  const {
    values,
    progressEdited,
    setProgressEdited,
    statusPicked,
    setStatusPicked,
    edit,
    commit,
    change,
    mediaProgress,
  } = model;
  return (
    <FieldGroup className={fieldsGrid}>
      <Field className={filterField}>
        <FieldLabel htmlFor="anime-list-status">Status</FieldLabel>
        <OptionSelect
          className={filterTrigger}
          contentClassName={selectMenu}
          disabled={busy}
          id="anime-list-status"
          onValueChange={(status) => {
            const option = aniListStatusLabels.find((item) => item.value === status);
            if (option) {
              setStatusPicked(true);
              change({ status: option.value });
            }
          }}
          options={aniListStatusLabels}
          placeholder="Not in list"
          value={editor.entry || statusPicked ? (values.status ?? "PLANNING") : null}
        />
      </Field>
      <AniListScoreField busy={busy} model={model} />
      <Field className={filterField}>
        <FieldLabel htmlFor="anime-list-progress">Episode progress</FieldLabel>
        <SuffixInput
          disabled={busy}
          id="anime-list-progress"
          max={media.episodes ?? 10_000}
          onBlur={commit}
          onChange={(event) => {
            setProgressEdited(true);
            edit({ progress: Number(event.target.value) });
          }}
          required
          suffix={media.episodes ?? "—"}
          value={(progressEdited ? values.progress : mediaProgress) ?? values.progress ?? 0}
        />
      </Field>
      {(
        [
          ["start", "Start date", "startedAt"],
          ["finish", "Finish date", "completedAt"],
        ] as const
      ).map(([id, label, key]) => (
        <Field className={filterField} key={id}>
          <FieldLabel htmlFor={`anime-list-${id}`}>{label}</FieldLabel>
          <AniListDatePicker
            change={(date) => change({ [key]: date })}
            disabled={busy}
            id={`anime-list-${id}`}
            label={label}
            value={values[key]}
          />
        </Field>
      ))}
      <Field className={filterField}>
        <FieldLabel htmlFor="anime-list-repeat">Total rewatches</FieldLabel>
        <Input
          className={`${editorControl} h-[42px]`}
          disabled={busy}
          id="anime-list-repeat"
          max={1000}
          min={0}
          onBlur={commit}
          onChange={(event) => edit({ repeat: Number(event.target.value) })}
          placeholder="—"
          type="number"
          value={values.repeat ?? ""}
        />
      </Field>
      {editor.options.advancedScoringEnabled ? (
        <FieldSet className="col-span-full">
          <FieldLegend variant="label">Advanced scores</FieldLegend>
          <FieldGroup className={fieldsGrid}>
            {editor.options.advancedScoring.map((name, index) => (
              <Field className={filterField} key={name}>
                <FieldLabel htmlFor={`anime-advanced-score-${index}`}>{name}</FieldLabel>
                <SuffixInput
                  disabled={busy}
                  id={`anime-advanced-score-${index}`}
                  max={100}
                  onBlur={commit}
                  onChange={(event) =>
                    edit({
                      advancedScores: (values.advancedScores ?? []).map((score, current) =>
                        current === index ? Number(event.target.value) : score,
                      ),
                    })
                  }
                  suffix={100}
                  value={values.advancedScores?.[index] ?? ""}
                />
              </Field>
            ))}
          </FieldGroup>
        </FieldSet>
      ) : null}
      <Field className={`${filterField} col-span-full`}>
        <FieldLabel htmlFor="anime-list-notes">Notes</FieldLabel>
        <Textarea
          className={`${editorControl} min-h-[84px] resize-y py-3`}
          disabled={busy}
          id="anime-list-notes"
          maxLength={6000}
          onBlur={commit}
          onChange={(event) => edit({ notes: event.target.value })}
          rows={3}
          value={values.notes ?? ""}
        />
      </Field>
    </FieldGroup>
  );
}

export function AniListListAside({
  model,
  editor,
  busy,
}: Pick<AniListListEditorProps, "editor" | "busy"> & {
  model: ReturnType<typeof useAniListListEditor>;
}) {
  const { values, edit, commit, change } = model;
  const selectedLists = new Set(values.customLists);
  return (
    <FieldGroup className="gap-[18px] max-[900px]:grid max-[900px]:grid-cols-3 max-[900px]:gap-x-7 max-[900px]:gap-y-5 max-[700px]:grid-cols-2 max-[700px]:gap-5 max-[480px]:grid-cols-1">
      <FieldSet className="min-w-0 gap-3">
        <FieldLegend className="mb-[10px] font-[650] text-(--text-secondary)" variant="label">
          Custom lists
        </FieldLegend>
        {editor.options.customLists.length ? (
          <FieldGroup>
            {editor.options.customLists.map((name, index) => (
              <Field key={name} orientation="horizontal">
                <Checkbox
                  checked={selectedLists.has(name)}
                  disabled={busy}
                  id={`anime-custom-list-${index}`}
                  onCheckedChange={(checked) =>
                    change({
                      customLists:
                        checked === true
                          ? [...(values.customLists ?? []), name]
                          : (values.customLists ?? []).filter((item) => item !== name),
                    })
                  }
                />
                <FieldLabel className="wrap-anywhere" htmlFor={`anime-custom-list-${index}`}>
                  {name}
                </FieldLabel>
              </Field>
            ))}
          </FieldGroup>
        ) : (
          <FieldDescription className="text-[12px]">
            No custom anime lists. Manage them in your AniList settings.
          </FieldDescription>
        )}
      </FieldSet>
      <Separator className="max-[900px]:hidden" />
      <FieldSet>
        <FieldLegend className="sr-only" variant="label">
          Visibility
        </FieldLegend>
        <FieldGroup>
          {(
            [
              ["private", "private", "Private", false],
              [
                "hidden",
                "hiddenFromStatusLists",
                "Hide from status lists",
                !editor.options.customLists.length,
              ],
            ] as const
          ).map(([id, key, label, disabled]) => (
            <Field key={id} orientation="horizontal">
              <Checkbox
                checked={values[key] ?? false}
                disabled={busy || disabled}
                id={`anime-list-${id}`}
                onCheckedChange={(checked) => change({ [key]: checked === true })}
              />
              <FieldLabel htmlFor={`anime-list-${id}`}>{label}</FieldLabel>
            </Field>
          ))}
        </FieldGroup>
      </FieldSet>
      <Field className={filterField}>
        <FieldLabel htmlFor="anime-list-priority">Priority</FieldLabel>
        <Input
          className={`${editorControl} h-[42px]`}
          disabled={busy}
          id="anime-list-priority"
          max={255}
          min={0}
          onBlur={commit}
          onChange={(event) => edit({ priority: Number(event.target.value) })}
          placeholder="—"
          type="number"
          value={values.priority ?? ""}
        />
      </Field>
    </FieldGroup>
  );
}
