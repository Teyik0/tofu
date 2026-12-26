import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import type { ReactNode } from "react";

import type {
  AutomationCriterion,
  AutomationDraft,
  AutomationPreferences,
} from "../../api/modules/automation/model";
import type { PluginState, SourcePluginId } from "../../api/modules/plugins/model";
import { ActionTooltip } from "../action-tooltip";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Field, FieldDescription, FieldLabel, FieldLegend, FieldSet } from "../ui/field";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "../ui/input-group";

export const sourceNames: Record<SourcePluginId, string> = {
  c411: "C411",
  nyaa: "Nyaa",
  tsundere: "Tsundere-Raws",
  v3x: "V3X",
};
const criterionNames: Record<AutomationCriterion, string> = {
  codec: "Codec",
  language: "Language",
  resolution: "Resolution",
  source: "Source",
};
export type AutomationSource = Pick<PluginState, "enabled" | "id" | "name">;

export function availableSources(values: SourcePluginId[], sources: AutomationSource[]) {
  const disabled = new Set(sources.filter((source) => !source.enabled).map((source) => source.id));
  return values.filter((id) => !disabled.has(id));
}

/** One-line summary of formats, e.g. "VOSTFR → VF · 1080p → 720p · Nyaa → Tsundere-Raws". */
export function preferenceSummary(preferences: AutomationPreferences, sources: AutomationSource[]) {
  return [
    preferences.languages.join(" → ") || "Any language",
    preferences.resolutions.join(" → ") || "Any resolution",
    preferences.codecs.join(" → ") || "Any codec",
    availableSources(preferences.sources, sources)
      .map((id) => sourceNames[id] ?? id)
      .join(" → ") || "No enabled source",
  ];
}

/**
 * Ordered multi-select: the first chip pressed is the most preferred. An empty selection
 * accepts every value, matching the rule engine.
 */
function ChipOrder<Value extends string>({
  id,
  label,
  description,
  anyLabel,
  options,
  values,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  anyLabel: string;
  options: Value[];
  values: Value[];
  onChange: (values: Value[]) => void;
}) {
  return (
    <FieldSet className="chip-field" data-value={values.join(",")} id={id}>
      <FieldLegend variant="label">{label}</FieldLegend>
      <div className="flex flex-wrap items-center gap-1.5">
        {[...new Set([...options, ...values])].map((option) => {
          const rank = values.indexOf(option);
          return (
            <button
              aria-pressed={rank >= 0}
              className="hover:border-input hover:text-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground [&_b]:bg-primary [&_b]:text-primary-foreground inline-flex h-[30px] items-center gap-1.5 rounded-full border border-(--line) bg-(--panel) px-3 text-[12.5px] font-[550] text-(--text-secondary) transition-[background,border-color,color] duration-150 ease-[ease] aria-pressed:border-[color-mix(in_srgb,var(--primary)_45%,transparent)] [&_b]:grid [&_b]:size-[17px] [&_b]:place-items-center [&_b]:rounded-full [&_b]:text-[10.5px]"
              key={option}
              onClick={() =>
                onChange(
                  rank >= 0 ? values.filter((value) => value !== option) : [...values, option],
                )
              }
              type="button"
            >
              {rank >= 0 ? <b aria-hidden="true">{rank + 1}</b> : null}
              {option}
            </button>
          );
        })}
        {values.length ? null : (
          <span className="text-muted-foreground ml-1 text-[12px]">{anyLabel}</span>
        )}
      </div>
      <FieldDescription>{description}</FieldDescription>
    </FieldSet>
  );
}

function MoveButtons({
  name,
  first,
  last,
  move,
}: {
  name: string;
  first: boolean;
  last: boolean;
  move: (direction: number) => void;
}) {
  return (
    <div className="ml-auto flex gap-0.5">
      {[-1, 1].map((direction) => (
        <ActionTooltip key={direction}>
          <Button
            aria-label={`Move ${name} ${direction < 0 ? "up" : "down"}`}
            disabled={direction < 0 ? first : last}
            onClick={() => move(direction)}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            {direction < 0 ? <ArrowUpIcon /> : <ArrowDownIcon />}
          </Button>
        </ActionTooltip>
      ))}
    </div>
  );
}

function swap<T>(values: T[], first: T, second: T | undefined) {
  if (second === undefined) {
    return values;
  }
  return values.map((value) => {
    if (value === first) {
      return second;
    }
    return value === second ? first : value;
  });
}

/** Enabled sources keep their priority order; unchecked ones are listed after them. */
function SourceOrder({
  id,
  values,
  onChange,
  sources,
}: {
  id: string;
  values: SourcePluginId[];
  onChange: (values: SourcePluginId[]) => void;
  sources: AutomationSource[];
}) {
  const visible = availableSources(values, sources);
  const selectedSources = new Set(visible);
  const names = Object.fromEntries(sources.map((source) => [source.id, source.name]));
  const listed = [
    ...visible,
    ...sources
      .filter((source) => source.enabled && !selectedSources.has(source.id))
      .map((source) => source.id),
  ];
  if (!listed.length) {
    return (
      <FieldSet>
        <FieldLegend variant="label">Sources, in priority order</FieldLegend>
        <FieldDescription>No source is enabled. Enable one in Plugins.</FieldDescription>
      </FieldSet>
    );
  }
  return (
    <FieldSet>
      <FieldLegend variant="label">Sources, in priority order</FieldLegend>
      <div className="flex flex-col overflow-hidden rounded-[10px] border border-(--line) bg-(--panel)">
        {listed.map((source, index) => {
          const used = selectedSources.has(source);
          return (
            <div
              className="data-[disabled=true]:text-muted-foreground flex min-h-9 items-center gap-2.5 border-b border-(--line-soft) py-0 pr-2 pl-3 text-[12.5px] last:border-b-0 [&_[data-slot=field-label]]:font-medium"
              data-disabled={!used}
              key={source}
            >
              <Checkbox
                checked={used}
                disabled={used && visible.length === 1}
                id={`${id}-${source}`}
                onCheckedChange={(checked) =>
                  onChange(
                    checked === true
                      ? [...values, source]
                      : values.filter((item) => item !== source),
                  )
                }
              />
              <span className="text-muted-foreground w-3.5 text-center text-[11px] tabular-nums">
                {used ? index + 1 : "–"}
              </span>
              <FieldLabel htmlFor={`${id}-${source}`}>{names[source] ?? source}</FieldLabel>
              {used ? (
                <MoveButtons
                  first={index === 0}
                  last={index === visible.length - 1}
                  move={(direction) => onChange(swap(values, source, visible[index + direction]))}
                  name={names[source] ?? source}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      <FieldDescription>At least one source. Enable sources in Plugins.</FieldDescription>
    </FieldSet>
  );
}

function CriteriaOrder({
  values,
  onChange,
}: {
  values: AutomationCriterion[];
  onChange: (values: AutomationCriterion[]) => void;
}) {
  return (
    <Field>
      <FieldLabel>When several versions match, compare by</FieldLabel>
      <div className="flex flex-col overflow-hidden rounded-[10px] border border-(--line) bg-(--panel)">
        {values.map((value, index) => (
          <div
            className="data-[disabled=true]:text-muted-foreground flex min-h-9 items-center gap-2.5 border-b border-(--line-soft) py-0 pr-2 pl-3 text-[12.5px] last:border-b-0 [&_[data-slot=field-label]]:font-medium"
            key={value}
          >
            <span className="text-muted-foreground w-3.5 text-center text-[11px] tabular-nums">
              {index + 1}
            </span>
            <span>{criterionNames[value]}</span>
            <MoveButtons
              first={index === 0}
              last={index === values.length - 1}
              move={(direction) => onChange(swap(values, value, values[index + direction]))}
              name={criterionNames[value]}
            />
          </div>
        ))}
      </div>
      <FieldDescription>The first criterion breaks ties before the next one.</FieldDescription>
    </Field>
  );
}

function MinutesField({
  id,
  label,
  description,
  min,
  value,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  min: number;
  value: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <InputGroup>
        <InputGroupInput
          id={id}
          max="1440"
          min={min}
          onChange={(event) => onChange(Number(event.target.value))}
          type="number"
          value={value}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>min</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
      <FieldDescription>{description}</FieldDescription>
    </Field>
  );
}

function Toggle({
  id,
  label,
  description,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Field
      className="items-start rounded-[10px] border border-(--line) bg-(--panel) p-3 [&_[data-slot=checkbox]]:mt-0.5 [&_[data-slot=field-description]]:mt-[3px] [&_[data-slot=field-description]]:text-[11.5px]"
      orientation="horizontal"
    >
      <Checkbox checked={checked} id={id} onCheckedChange={(value) => onChange(value === true)} />
      <div>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <FieldDescription>{description}</FieldDescription>
      </div>
    </Field>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="fields-section grid grid-cols-[150px_minmax(0,1fr)] gap-[18px] border-t border-(--line) pt-3.5 max-[860px]:grid-cols-[minmax(0,1fr)] max-[860px]:gap-2.5">
      <h4 className="text-[12.5px] font-[650] text-(--text-secondary)">{title}</h4>
      <div className="flex min-w-0 flex-col gap-[18px]">{children}</div>
    </section>
  );
}

/**
 * Formats, sources, timing and behavior. Used by the general preferences, by rules, and by
 * AniList tracking; `idPrefix` keeps field ids unique per form.
 */
export function PreferenceFields<Value extends AutomationPreferences>({
  idPrefix,
  value,
  onChange,
  sources,
}: {
  idPrefix: string;
  value: Value;
  onChange: (value: Value) => void;
  sources: AutomationSource[];
}) {
  const set = <K extends keyof AutomationPreferences>(key: K, next: Value[K]) =>
    onChange({ ...value, [key]: next });
  return (
    <>
      <Section title="Quality">
        <ChipOrder
          anyLabel="Any language"
          description="Tap in order of preference. None selected accepts every language. MULTI does not guarantee French subtitles."
          id={`${idPrefix}-language`}
          label="Languages"
          onChange={(next) => set("languages", next)}
          options={["VF", "VOSTFR", "MULTI"]}
          values={value.languages}
        />
        <ChipOrder
          anyLabel="Any resolution"
          description="Tap in order of preference. None selected accepts every resolution."
          id={`${idPrefix}-resolution`}
          label="Resolutions"
          onChange={(next) => set("resolutions", next)}
          options={["2160p", "1080p", "900p", "720p", "480p"]}
          values={value.resolutions}
        />
        <ChipOrder
          anyLabel="Any codec"
          description="Leave empty unless your player needs a specific codec."
          id={`${idPrefix}-codec`}
          label="Codecs"
          onChange={(next) => set("codecs", next)}
          options={["H.265", "H.264", "AV1"]}
          values={value.codecs}
        />
      </Section>
      <Section title="Sources & ranking">
        <div className="grid grid-cols-2 items-start gap-[18px] max-[600px]:grid-cols-[minmax(0,1fr)]">
          <SourceOrder
            id={`${idPrefix}-source`}
            onChange={(next) => set("sources", next)}
            sources={sources}
            values={value.sources}
          />
          <CriteriaOrder onChange={(next) => set("priority", next)} values={value.priority} />
        </div>
      </Section>
      <Section title="Timing">
        <div className="grid grid-cols-2 items-start gap-[18px] max-[600px]:grid-cols-[minmax(0,1fr)]">
          <MinutesField
            description="How often Tofu asks your sources for new releases."
            id={`${idPrefix}-interval`}
            label="Check every"
            min={1}
            onChange={(next) => set("intervalMinutes", next)}
            value={value.intervalMinutes}
          />
          <MinutesField
            description="0 = take the first acceptable version. Otherwise a fallback version waits in the Inbox for this long; the ideal version never waits."
            id={`${idPrefix}-wait`}
            label="Wait for a better version"
            min={0}
            onChange={(next) => set("waitMinutes", next)}
            value={value.waitMinutes}
          />
        </div>
      </Section>
      <Section title="Behavior">
        <div className="grid grid-cols-2 items-start gap-[18px] max-[600px]:grid-cols-[minmax(0,1fr)]">
          <Toggle
            checked={value.automatic}
            description="When off, every match waits in the Inbox for your confirmation."
            id={`${idPrefix}-automatic`}
            label="Download automatically"
            onChange={(next) => set("automatic", next)}
          />
          <Toggle
            checked={value.paused}
            description="Torrents are added but do not start until you resume them."
            id={`${idPrefix}-paused`}
            label="Add torrents paused"
            onChange={(next) => set("paused", next)}
          />
          <Toggle
            checked={value.excludePacks}
            description="Skip batches and complete seasons; follow single episodes."
            id={`${idPrefix}-excludePacks`}
            label="Exclude packs"
            onChange={(next) => set("excludePacks", next)}
          />
          <Toggle
            checked={value.deleteReplacedFiles}
            description="When a better version finishes, delete the old files instead of keeping them."
            id={`${idPrefix}-deleteReplacedFiles`}
            label="Delete replaced files"
            onChange={(next) => set("deleteReplacedFiles", next)}
          />
        </div>
      </Section>
    </>
  );
}

export function RuleFields({
  draft,
  onChange,
  identity,
  sources,
}: {
  draft: AutomationDraft;
  onChange: (draft: AutomationDraft) => void;
  identity: ReactNode;
  sources: AutomationSource[];
}) {
  const set = <K extends keyof AutomationDraft>(key: K, value: AutomationDraft[K]) =>
    onChange({ ...draft, [key]: value });
  return (
    <div className="flex flex-col gap-3.5 [&>section:first-child]:border-t-0 [&>section:first-child]:pt-0">
      <Section title="What to follow">
        {identity}
        <div className="grid grid-cols-2 items-start gap-[18px] max-[600px]:grid-cols-[minmax(0,1fr)]">
          <Field>
            <FieldLabel htmlFor="automation-season">Season</FieldLabel>
            <Input
              id="automation-season"
              min="0"
              onChange={(event) =>
                set("season", event.target.value ? Number(event.target.value) : null)
              }
              placeholder="All seasons"
              type="number"
              value={draft.season ?? ""}
            />
            <FieldDescription>
              Leave empty for all seasons. Season 0 follows specials.
            </FieldDescription>
          </Field>
          <Toggle
            checked={draft.includeExisting}
            description="Also download releases published before this rule existed."
            id="automation-includeExisting"
            label="Include existing releases"
            onChange={(next) => set("includeExisting", next)}
          />
        </div>
      </Section>
      <PreferenceFields
        idPrefix="automation"
        onChange={(next) => onChange({ ...draft, ...next })}
        sources={sources}
        value={{ ...draft, deleteReplacedFiles: draft.deleteReplacedFiles === true }}
      />
      <Section title="State">
        <Toggle
          checked={draft.enabled}
          description="A paused rule keeps its settings and history but stops checking."
          id="automation-enabled"
          label="Enable this automation"
          onChange={(next) => set("enabled", next)}
        />
      </Section>
    </div>
  );
}
