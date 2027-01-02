import { ChevronDownIcon, SlidersHorizontalIcon } from "lucide-react";
import type { ReactNode } from "react";

import type { AutomationDraft } from "@/api/modules/automation/model";
import type { LiveState } from "@/api/modules/torrents/helpers/projection";

import { OptionSelect } from "../option-select";
import { Field, FieldGroup, FieldLabel } from "../ui/field";
import type { AutomationSource } from "./automation-fields";
import { availableSources, PreferenceFields, sourceNames } from "./automation-fields";

const languages = [
  { label: "Any language", value: "any" },
  { label: "VOSTFR", value: "VOSTFR" },
  { label: "VF", value: "VF" },
  { label: "MULTI", value: "MULTI" },
] as const;

export function CompactAutomationFields({
  draft,
  onChange,
  busy,
  prefix,
  destinations,
  children,
  advanced,
  sources,
}: {
  draft: AutomationDraft;
  onChange: (value: AutomationDraft) => void;
  busy: boolean;
  prefix: string;
  destinations: NonNullable<LiveState["host"]>["destinations"];
  children: ReactNode;
  advanced?: ReactNode;
  sources: AutomationSource[];
}) {
  const qualities = [...new Set(["2160p", "1080p", "900p", "720p", "480p", ...draft.resolutions])];
  return (
    <>
      <FieldGroup className="grid grid-cols-2 gap-3.5">
        <Field className="col-span-full">
          <FieldLabel htmlFor={`${prefix}-destination`}>Download to</FieldLabel>
          <OptionSelect
            disabled={busy}
            id={`${prefix}-destination`}
            onValueChange={(value) => onChange({ ...draft, destinationId: value })}
            options={destinations.map((destination) => ({
              label: destination.name,
              value: destination.id,
            }))}
            value={draft.destinationId}
          />
        </Field>
        {(
          [
            [
              "quality",
              "Preferred quality",
              "resolutions",
              [
                { label: "Any quality", value: "any" },
                ...qualities.map((value) => ({ label: value, value })),
              ],
            ],
            ["language", "Language", "languages", languages],
          ] as const
        ).map(([id, label, key, options]) => (
          <Field key={id}>
            <FieldLabel htmlFor={`${prefix}-${id}`}>{label}</FieldLabel>
            <OptionSelect
              disabled={busy}
              id={`${prefix}-${id}`}
              onValueChange={(value) =>
                onChange({
                  ...draft,
                  [key]:
                    value === "any" ? [] : [value, ...draft[key].filter((item) => item !== value)],
                })
              }
              options={options}
              value={draft[key][0] ?? "any"}
            />
          </Field>
        ))}
      </FieldGroup>
      <p className="text-muted-foreground mt-3.5 flex items-center gap-1.5 text-[11px] [&_svg]:size-[13px] [&_svg]:shrink-0">
        <SlidersHorizontalIcon aria-hidden="true" />
        <span>
          {availableSources(draft.sources, sources)
            .map((source) => sourceNames[source] ?? source)
            .join(" → ") || "No enabled source"}{" "}
          · {draft.codecs.join(" → ") || "Any codec"}
        </span>
      </p>
      {children}
      <details className="border-border [&_summary:focus-visible]:outline-ring [&_summary]:text-muted-foreground mt-5 border-t pt-3.5 [&_summary]:flex [&_summary]:w-fit [&_summary]:cursor-pointer [&_summary]:list-none [&_summary]:items-center [&_summary]:gap-[7px] [&_summary]:text-[12px] [&_summary_svg]:size-3.5 [&_summary::-webkit-details-marker]:hidden [&_summary:focus-visible]:rounded-[3px] [&_summary:focus-visible]:outline-2 [&_summary:focus-visible]:outline-offset-4 [&[open]_summary_svg]:[transform:rotate(180deg)]">
        <summary>
          Advanced preferences <ChevronDownIcon aria-hidden="true" />
        </summary>
        <fieldset className="flex min-w-0 flex-col gap-[18px] pt-[18px]" disabled={busy}>
          {advanced}
          <PreferenceFields
            idPrefix={`${prefix}-advanced`}
            onChange={onChange}
            sources={sources}
            value={{ ...draft, deleteReplacedFiles: draft.deleteReplacedFiles === true }}
          />
        </fieldset>
      </details>
    </>
  );
}
