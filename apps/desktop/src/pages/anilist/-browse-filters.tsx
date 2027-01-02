import { cn } from "cn";
import { ChevronDownIcon, XIcon } from "lucide-react";
import { useState } from "react";

import type {
  AniListCatalogFilters,
  AniListCatalogSort,
} from "../../api/modules/anilist/helpers/catalog";
import type { AniListCatalogOptions, AniListMedia } from "../../api/modules/anilist/helpers/types";
import type { SelectOption } from "../../components/option-select";
import { OptionSelect } from "../../components/option-select";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu";
import { Field, FieldGroup, FieldLabel } from "../../components/ui/field";
import { Input } from "../../components/ui/input";

export const filterClass =
  "flex min-w-0 flex-col gap-2.5 [&>:is(label,span)]:font-[650] [&>:is(label,span)]:text-(--text-secondary) [&>:is(label,span)]:text-[13px]";
export const filterTriggerClass =
  "h-[42px] w-full min-w-0 justify-between rounded-[6px] border-0 bg-(--panel) px-3.5 py-0 font-medium text-(--text-secondary) shadow-[0_4px_14px_var(--panel-shadow)] hover:bg-(--panel) hover:text-foreground focus-visible:ring-0 aria-expanded:bg-(--panel) aria-expanded:text-(--text-secondary) aria-expanded:hover:text-foreground data-[size=default]:h-[42px] has-data-[icon=inline-end]:pr-3.5 has-data-[icon=inline-start]:pl-3.5 group-data-[selected=true]/filter-control:pr-[42px] group-data-[selected=true]/filter-control:text-(--anilist-accent)! dark:bg-(--panel) dark:hover:bg-(--panel) [&>span]:truncate [&_svg]:text-muted-foreground";
const filterControlClass = "group/filter-control relative min-w-0";
const genreBadgeClass =
  "h-[26px] rounded-[6px] bg-accent px-2 font-semibold text-(--text-secondary)";
export const genreMenuClass =
  "w-(--anchor-width) min-w-[170px] max-h-[min(540px,var(--available-height))] rounded-[6px] bg-(--panel) p-2.5 text-(--text-secondary) shadow-[0_8px_24px_var(--panel-shadow)] ring-0 [--anilist-accent-foreground:var(--primary-foreground)] [--anilist-accent:var(--primary)] [--popover-foreground:var(--text-secondary)] [--popover:var(--panel)] **:data-[slot=dropdown-menu-label]:px-[5px] **:data-[slot=dropdown-menu-label]:pt-1 **:data-[slot=dropdown-menu-label]:pb-2 **:data-[slot=dropdown-menu-label]:font-bold **:data-[slot=dropdown-menu-label]:uppercase **:data-[slot=dropdown-menu-label]:tracking-[0.5px] **:data-[slot=dropdown-menu-checkbox-item]:min-h-[38px] **:data-[slot=dropdown-menu-checkbox-item]:rounded-[5px] **:data-[slot=dropdown-menu-checkbox-item]:pr-7 **:data-[slot=dropdown-menu-checkbox-item]:pl-3 **:data-[slot=dropdown-menu-checkbox-item]:font-semibold **:data-[slot=dropdown-menu-checkbox-item]:text-[14px] **:data-checked:bg-background **:data-checked:text-(--anilist-accent) **:data-highlighted:bg-background **:data-highlighted:text-(--anilist-accent) [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span]:flex [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span]:size-[17px] [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span]:items-center [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span]:justify-center [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span]:rounded-full [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span]:bg-(--anilist-accent) [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span]:text-(--anilist-accent-foreground) [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span>svg]:size-3 [&_[data-slot=dropdown-menu-checkbox-item-indicator]>span>svg]:stroke-3";
export const selectMenuClass =
  "w-(--anchor-width) min-w-[170px] max-h-[min(540px,var(--available-height))] rounded-[6px] bg-(--panel) p-2.5 text-(--text-secondary) shadow-[0_8px_24px_var(--panel-shadow)] ring-0 [--anilist-accent-foreground:var(--primary-foreground)] [--anilist-accent:var(--primary)] [--popover-foreground:var(--text-secondary)] [--popover:var(--panel)] **:data-[slot=select-item]:min-h-[38px] **:data-[slot=select-item]:rounded-[5px] **:data-[slot=select-item]:pr-7 **:data-[slot=select-item]:pl-3 **:data-[slot=select-item]:font-semibold **:data-[slot=select-item]:text-[14px] **:data-highlighted:bg-background **:data-highlighted:text-(--anilist-accent) **:data-selected:bg-background **:data-selected:text-(--anilist-accent) [&_[data-slot=select-item-indicator]]:flex [&_[data-slot=select-item-indicator]]:size-[17px] [&_[data-slot=select-item-indicator]]:items-center [&_[data-slot=select-item-indicator]]:justify-center [&_[data-slot=select-item-indicator]]:rounded-full [&_[data-slot=select-item-indicator]]:bg-(--anilist-accent) [&_[data-slot=select-item-indicator]]:text-(--anilist-accent-foreground) [&_[data-slot=select-item]_[data-slot=select-item-indicator]>svg]:size-3 [&_[data-slot=select-item]_[data-slot=select-item-indicator]>svg]:stroke-3";
export const catalogSortOptions = [
  { label: "Title", value: "title" },
  { label: "Popularity", value: "popularity" },
  { label: "Average Score", value: "score" },
  { label: "Trending", value: "trending" },
  { label: "Favorites", value: "favourites" },
  { label: "Date Added", value: "added" },
  { label: "Release Date", value: "released" },
] satisfies { label: string; value: AniListCatalogSort }[];
export const airingOptions = [
  { label: "Any", value: "any" },
  { label: "Airing", value: "RELEASING" },
  { label: "Finished", value: "FINISHED" },
  { label: "Not Yet Aired", value: "NOT_YET_RELEASED" },
  { label: "Cancelled", value: "CANCELLED" },
  { label: "Hiatus", value: "HIATUS" },
];
export const countryOptions = [
  { label: "Any", value: "any" },
  { label: "Japan", value: "JP" },
  { label: "South Korea", value: "KR" },
  { label: "China", value: "CN" },
  { label: "Taiwan", value: "TW" },
];
export const sourceOptions = [
  { label: "Any", value: "any" },
  { label: "Original", value: "ORIGINAL" },
  { label: "Manga", value: "MANGA" },
  { label: "Light Novel", value: "LIGHT_NOVEL" },
  { label: "Visual Novel", value: "VISUAL_NOVEL" },
  { label: "Video Game", value: "VIDEO_GAME" },
  { label: "Other", value: "OTHER" },
  { label: "Novel", value: "NOVEL" },
  { label: "Doujinshi", value: "DOUJINSHI" },
  { label: "Anime", value: "ANIME" },
  { label: "Web Novel", value: "WEB_NOVEL" },
  { label: "Live Action", value: "LIVE_ACTION" },
  { label: "Game", value: "GAME" },
  { label: "Comic", value: "COMIC" },
  { label: "Multimedia Project", value: "MULTIMEDIA_PROJECT" },
  { label: "Picture Book", value: "PICTURE_BOOK" },
];
export interface BrowseFilters {
  airingStatus: string;
  countryOfOrigin: string;
  doujin: NonNullable<AniListCatalogFilters["doujin"]>;
  durationMax: string;
  durationMin: string;
  episodesMax: string;
  episodesMin: string;
  excludedGenres: string[];
  excludedTags: string[];
  source: string;
  streamingOn: string;
  tags: string[];
  yearMax: string;
  yearMin: string;
}
export const noBrowseFilters: BrowseFilters = {
  airingStatus: "any",
  countryOfOrigin: "any",
  doujin: "any",
  durationMax: "",
  durationMin: "",
  episodesMax: "",
  episodesMin: "",
  excludedGenres: [],
  excludedTags: [],
  source: "any",
  streamingOn: "any",
  tags: [],
  yearMax: "",
  yearMin: "",
};
export function browseRequest(filters: BrowseFilters): AniListCatalogFilters {
  return {
    airingStatus: filters.airingStatus === "any" ? undefined : filters.airingStatus,
    countryOfOrigin: filters.countryOfOrigin === "any" ? undefined : filters.countryOfOrigin,
    doujin: filters.doujin,
    durationMax: filters.durationMax ? Number(filters.durationMax) : undefined,
    durationMin: filters.durationMin ? Number(filters.durationMin) : undefined,
    episodesMax: filters.episodesMax ? Number(filters.episodesMax) : undefined,
    episodesMin: filters.episodesMin ? Number(filters.episodesMin) : undefined,
    excludedGenres: filters.excludedGenres,
    excludedTags: filters.excludedTags,
    source: filters.source === "any" ? undefined : filters.source,
    streamingOn: filters.streamingOn === "any" ? undefined : Number(filters.streamingOn),
    tags: filters.tags,
    yearMax: filters.yearMax ? Number(filters.yearMax) : undefined,
    yearMin: filters.yearMin ? Number(filters.yearMin) : undefined,
  };
}
function inRange(value: number | null | undefined, min: string, max: string) {
  return (
    !(min || max) ||
    (value !== null &&
      value !== undefined &&
      (!min || value >= Number(min)) &&
      (!max || value <= Number(max)))
  );
}
export function matchesBrowseFilters(media: AniListMedia, filters: BrowseFilters) {
  return (
    (filters.airingStatus === "any" || media.airingStatus === filters.airingStatus) &&
    (filters.streamingOn === "any" || media.streamingOn?.includes(Number(filters.streamingOn))) &&
    (filters.countryOfOrigin === "any" || media.countryOfOrigin === filters.countryOfOrigin) &&
    (filters.source === "any" || media.source === filters.source) &&
    filters.tags.every((tag) => media.tags?.some((item) => item.name === tag && item.rank >= 18)) &&
    !filters.excludedGenres.some((genre) => media.genres.includes(genre)) &&
    !filters.excludedTags.some((tag) =>
      media.tags?.some((item) => item.name === tag && item.rank >= 18),
    ) &&
    inRange(
      media.startDate ? Math.floor(media.startDate / 10_000) : null,
      filters.yearMin,
      filters.yearMax,
    ) &&
    inRange(media.episodes, filters.episodesMin, filters.episodesMax) &&
    inRange(media.duration, filters.durationMin, filters.durationMax)
  );
}
export function compareBrowseMedia(a: AniListMedia, b: AniListMedia, sort: AniListCatalogSort) {
  const field = {
    added: "mediaId",
    favourites: "favourites",
    popularity: "popularity",
    released: "startDate",
    score: "averageScore",
    trending: "trending",
  } as const;
  if (sort !== "title") {
    const left = a[field[sort]] ?? null;
    const right = b[field[sort]] ?? null;
    if (left !== right) {
      return left === null ? 1 : right === null ? -1 : right - left;
    }
  }
  return a.title.localeCompare(b.title, "en-US");
}

function SelectionSummary({ names, hidden }: { names: string[]; hidden?: boolean }) {
  return (
    <span aria-hidden={hidden ? "true" : undefined} className="flex min-w-0 items-center gap-1">
      {names.length ? (
        <>
          <Badge
            className={`${genreBadgeClass} min-w-0 shrink overflow-hidden text-ellipsis`}
            variant="secondary"
          >
            {names[0]}
          </Badge>
          {names.length > 1 ? (
            <Badge className={genreBadgeClass} variant="secondary">
              +{names.length - 1}
            </Badge>
          ) : null}
        </>
      ) : (
        "Any"
      )}
    </span>
  );
}
export function ClearButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      aria-label={`Clear ${label}`}
      className="text-muted-foreground absolute inset-y-0 right-1.5 left-auto my-auto rounded-[4px] hover:text-(--anilist-accent)"
      onClick={onClick}
      size="icon-sm"
      variant="ghost"
    >
      <XIcon />
    </Button>
  );
}
export function GenreTagFilter({
  genres,
  options,
  filters,
  update,
}: {
  genres: string[];
  options: AniListCatalogOptions | null;
  filters: BrowseFilters & { genres: string[] };
  update: (patch: Partial<BrowseFilters & { genres: string[] }>) => void;
}) {
  const names = [...filters.genres, ...filters.tags];
  const selectedGenres = new Set(filters.genres);
  const selectedTags = new Set(filters.tags);
  return (
    <div className={filterClass}>
      <span id="anilist-genres-label">Genres &amp; Tags</span>
      <div className={filterControlClass} data-selected={names.length > 0}>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                aria-labelledby="anilist-genres-label anilist-genres-value"
                className={filterTriggerClass}
                variant="ghost"
              >
                <span className="sr-only" id="anilist-genres-value">
                  {names.join(", ") || "Any"}
                </span>
                <SelectionSummary hidden names={names} />
                {names.length ? null : <ChevronDownIcon data-icon="inline-end" />}
              </Button>
            }
          />
          <DropdownMenuContent align="start" className={genreMenuClass} sideOffset={10}>
            <DropdownMenuGroup>
              <DropdownMenuLabel>Genres</DropdownMenuLabel>
              {genres.map((genre) => (
                <DropdownMenuCheckboxItem
                  checked={selectedGenres.has(genre)}
                  closeOnClick={false}
                  key={genre}
                  onCheckedChange={(checked) =>
                    update({
                      genres: checked
                        ? [...filters.genres, genre]
                        : filters.genres.filter((item) => item !== genre),
                    })
                  }
                >
                  {genre}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuGroup>
              <DropdownMenuLabel>Tags</DropdownMenuLabel>
              {(options?.tags ?? []).map((tag) => (
                <DropdownMenuCheckboxItem
                  checked={selectedTags.has(tag.name)}
                  closeOnClick={false}
                  disabled={filters.tags.length >= 30 && !selectedTags.has(tag.name)}
                  key={tag.name}
                  onCheckedChange={(checked) =>
                    update({
                      tags: checked
                        ? filters.tags.length < 30 && !selectedTags.has(tag.name)
                          ? [...filters.tags, tag.name]
                          : filters.tags
                        : filters.tags.filter((item) => item !== tag.name),
                    })
                  }
                >
                  {tag.name}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {names.length ? (
          <ClearButton label="genres and tags" onClick={() => update({ genres: [], tags: [] })} />
        ) : null}
      </div>
    </div>
  );
}
export function CatalogSelectFilter<Value extends string>({
  id,
  label,
  value,
  options,
  onValueChange,
}: {
  id: string;
  label: string;
  value: Value | "any";
  options: readonly SelectOption<Value | "any">[];
  onValueChange: (value: Value | "any") => void;
}) {
  return (
    <Field className={filterClass}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <div className={filterControlClass} data-selected={value !== "any"}>
        <OptionSelect
          className={cn(
            filterTriggerClass,
            "group-data-[selected=true]/filter-control:[&>span:last-child]:invisible",
          )}
          contentClassName={selectMenuClass}
          disabled={!options.length}
          id={id}
          onValueChange={onValueChange}
          options={options}
          value={value}
        />
        {value === "any" ? null : (
          <ClearButton label={label.toLowerCase()} onClick={() => onValueChange("any")} />
        )}
      </div>
    </Field>
  );
}
export function CatalogMultiSelectFilter<Value extends string>({
  id,
  label,
  value,
  options,
  onValueChange,
}: {
  id: string;
  label: string;
  value: Value[];
  options: readonly SelectOption<Value>[];
  onValueChange: (value: Value[]) => void;
}) {
  const summary = value.map(
    (item) => options.find((option) => option.value === item)?.label ?? item,
  );
  const selected = new Set(value);
  return (
    <Field className={filterClass}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <div className={filterControlClass} data-selected={value.length > 0}>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                aria-label={`${label}: ${summary.join(", ") || "Any"}`}
                className={filterTriggerClass}
                id={id}
                variant="ghost"
              >
                <SelectionSummary names={summary} />
                {value.length ? null : <ChevronDownIcon data-icon="inline-end" />}
              </Button>
            }
          />
          <DropdownMenuContent align="start" className={genreMenuClass} sideOffset={10}>
            <DropdownMenuGroup>
              <DropdownMenuCheckboxItem
                checked={!value.length}
                closeOnClick={false}
                onCheckedChange={() => onValueChange([])}
              >
                Any
              </DropdownMenuCheckboxItem>
              {options.map((option) => (
                <DropdownMenuCheckboxItem
                  checked={selected.has(option.value)}
                  closeOnClick={false}
                  key={option.value}
                  onCheckedChange={(checked) =>
                    onValueChange(
                      checked
                        ? [...value, option.value]
                        : value.filter((item) => item !== option.value),
                    )
                  }
                >
                  {option.label}
                </DropdownMenuCheckboxItem>
              ))}
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {value.length ? (
          <ClearButton label={label.toLowerCase()} onClick={() => onValueChange([])} />
        ) : null}
      </div>
    </Field>
  );
}
function ExclusionFilter({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: string[];
  value: string[];
  onChange: (value: string[]) => void;
}) {
  const [search, setSearch] = useState("");
  const selected = new Set(value);
  return (
    <Field className={filterClass}>
      <FieldLabel>{label}</FieldLabel>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              aria-label={`${label}: ${value.join(", ") || "None"}`}
              className={filterTriggerClass}
              variant="ghost"
            >
              <span>{value.join(", ") || "None"}</span>
              <ChevronDownIcon data-icon="inline-end" />
            </Button>
          }
        />
        <DropdownMenuContent align="start" className={genreMenuClass}>
          <Input
            aria-label={`Find ${label.toLowerCase()}`}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search"
            value={search}
          />
          <DropdownMenuGroup>
            <DropdownMenuLabel>{label}</DropdownMenuLabel>
            {options
              .filter((name) =>
                name.toLocaleLowerCase("en-US").includes(search.toLocaleLowerCase("en-US")),
              )
              .map((name) => (
                <DropdownMenuCheckboxItem
                  checked={selected.has(name)}
                  key={name}
                  onCheckedChange={(checked) =>
                    onChange(checked ? [...value, name] : value.filter((item) => item !== name))
                  }
                >
                  {name}
                </DropdownMenuCheckboxItem>
              ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </Field>
  );
}
export function BrowseAdvancedFilters({
  filters,
  options,
  genres,
  update,
}: {
  filters: BrowseFilters;
  options: AniListCatalogOptions | null;
  genres: string[];
  update: (patch: Partial<BrowseFilters>) => void;
}) {
  const streamingOptions = [
    { label: "Any", value: "any" },
    ...(options?.streaming ?? []).map((site) => ({ label: site.name, value: String(site.id) })),
  ];
  return (
    <FieldGroup className="col-span-full grid grid-cols-4 gap-x-6 gap-y-[18px] max-[701px]:grid-cols-2">
      {(
        [
          { key: "airingStatus", label: "Airing Status", options: airingOptions },
          { key: "streamingOn", label: "Streaming On", options: streamingOptions },
          { key: "countryOfOrigin", label: "Country of Origin", options: countryOptions },
          { key: "source", label: "Source Material", options: sourceOptions },
        ] as const
      ).map((field) => (
        <CatalogSelectFilter
          id={`anilist-${field.key}`}
          key={field.key}
          label={field.label}
          onValueChange={(value) => update({ [field.key]: value })}
          options={field.options}
          value={filters[field.key]}
        />
      ))}
      {(
        [
          { label: "Year Range", lower: 1900, max: "yearMax", min: "yearMin", upper: 2200 },
          { label: "Episodes", lower: 0, max: "episodesMax", min: "episodesMin", upper: 100_000 },
          {
            label: "Duration (minutes)",
            lower: 0,
            max: "durationMax",
            min: "durationMin",
            upper: 100_000,
          },
        ] as const
      ).map((range) => (
        <Field className={filterClass} key={range.min}>
          <FieldLabel htmlFor={`anilist-${range.min}`}>{range.label}</FieldLabel>
          <div className="flex gap-2">
            {[range.min, range.max].map((key, index) => (
              <Input
                aria-label={`${range.label} ${index === 0 ? "minimum" : "maximum"}`}
                className="h-10"
                id={`anilist-${key}`}
                key={key}
                max={range.upper}
                min={range.lower}
                onChange={(event) => update({ [key]: event.target.value })}
                placeholder={index === 0 ? "Min" : "Max"}
                step={1}
                type="number"
                value={filters[key]}
              />
            ))}
          </div>
        </Field>
      ))}
      <ExclusionFilter
        label="Exclude Genres"
        onChange={(excludedGenres) => update({ excludedGenres })}
        options={genres}
        value={filters.excludedGenres}
      />
      <ExclusionFilter
        label="Exclude Tags"
        onChange={(excludedTags) => update({ excludedTags })}
        options={options?.tags.map((tag) => tag.name) ?? []}
        value={filters.excludedTags}
      />
    </FieldGroup>
  );
}
