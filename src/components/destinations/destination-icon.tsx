import {
  ArchiveIcon,
  BookOpenIcon,
  CloudIcon,
  CodeIcon,
  FilmIcon,
  FlameIcon,
  FolderIcon,
  Gamepad2Icon,
  HeartIcon,
  MusicIcon,
  StarIcon,
  TvIcon,
} from "lucide-react";
import { useId } from "react";

import type { DestinationIconName } from "../../api/modules/destinations/model";
import { destinationIconNames } from "../../api/modules/destinations/model";
import { FieldLabel, FieldLegend, FieldSet } from "../ui/field";
import { RadioGroup, RadioGroupItem } from "../ui/radio-group";

const threadIcons = {
  archive: { icon: ArchiveIcon, label: "Archive" },
  book: { icon: BookOpenIcon, label: "Book" },
  cloud: { icon: CloudIcon, label: "Cloud" },
  code: { icon: CodeIcon, label: "Code" },
  film: { icon: FilmIcon, label: "Film" },
  flame: { icon: FlameIcon, label: "Flame" },
  folder: { icon: FolderIcon, label: "Folder" },
  gamepad: { icon: Gamepad2Icon, label: "Gamepad" },
  heart: { icon: HeartIcon, label: "Heart" },
  music: { icon: MusicIcon, label: "Music" },
  star: { icon: StarIcon, label: "Star" },
  tv: { icon: TvIcon, label: "TV" },
} satisfies Record<DestinationIconName, { icon: typeof FolderIcon; label: string }>;

export function DestinationIcon({ name }: { name: DestinationIconName }) {
  const Glyph = threadIcons[name].icon;
  return <Glyph aria-hidden="true" />;
}

export function DestinationIconPicker({
  value,
  onChange,
  disabled,
}: {
  value: DestinationIconName;
  onChange: (value: DestinationIconName) => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <FieldSet>
      <FieldLegend variant="label">Thread icon</FieldLegend>
      <RadioGroup
        aria-label="Thread icon"
        className="border-border grid-cols-12 gap-1 rounded-lg border bg-[color-mix(in_srgb,var(--input)_18%,transparent)] p-1"
        disabled={disabled}
        onValueChange={(selected) => {
          const name = destinationIconNames.find((key) => key === selected);
          if (name) {
            onChange(name);
          }
        }}
        value={value}
      >
        {destinationIconNames.map((name) => {
          const { icon: Glyph, label } = threadIcons[name];
          return (
            <FieldLabel
              className="text-muted-foreground hover:bg-muted hover:text-foreground has-data-checked:bg-secondary data-[selected=true]:bg-secondary data-[selected=true]:text-secondary-foreground dark:has-data-checked:bg-secondary relative flex aspect-square w-full min-w-0 cursor-pointer items-center justify-center gap-0 rounded-md transition-[background-color,color] duration-[120ms] ease-[ease] has-focus-visible:outline-2 has-focus-visible:outline-offset-1 has-focus-visible:outline-[color-mix(in_srgb,var(--ring)_60%,transparent)] has-focus-visible:outline-solid has-data-disabled:cursor-default has-data-disabled:opacity-50 data-[selected=true]:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--primary)_45%,transparent)] [&>svg]:size-4"
              data-selected={value === name}
              htmlFor={`${id}-${name}`}
              key={name}
              title={`${label} icon`}
            >
              <RadioGroupItem
                aria-label={`${label} icon`}
                // Out of the flex flow, so the glyph stays centered in its cell.
                className="sr-only absolute"
                id={`${id}-${name}`}
                value={name}
              />
              <Glyph aria-hidden="true" />
            </FieldLabel>
          );
        })}
      </RadioGroup>
    </FieldSet>
  );
}
