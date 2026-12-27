import { cn } from "cn";
import {
  ArrowUpDownIcon,
  Grid3x3Icon,
  LayoutGridIcon,
  ListIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  TagsIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { ActionTooltip } from "../../components/action-tooltip";
import { OptionSelect } from "../../components/option-select";
import { Button } from "../../components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "../../components/ui/input-group";
import { Label } from "../../components/ui/label";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import {
  BrowseAdvancedFilters,
  CatalogMultiSelectFilter,
  CatalogSelectFilter,
  filterClass,
  filterTriggerClass,
  GenreTagFilter,
  selectMenuClass,
} from "./-browse-filters";
import type { SortValue, useLibraryFilters } from "./-library-filters";
import { formatLabel, progressOptions, seasonOptions, trackingOptions } from "./-library-filters";
import type { useAniListCatalog } from "./hooks/-use-anilist-catalog";

type FilterModel = ReturnType<typeof useLibraryFilters>;
type CatalogModel = ReturnType<typeof useAniListCatalog>;
type ViewValue = "cards" | "compact" | "list";
const viewOptions = [
  { icon: LayoutGridIcon, label: "Large cards", value: "cards" },
  { icon: Grid3x3Icon, label: "Compact cards", value: "compact" },
  { icon: ListIcon, label: "List", value: "list" },
] satisfies { icon: typeof ListIcon; label: string; value: ViewValue }[];

export function LibraryControls({
  model,
  browsing,
  catalog,
  search,
  setSearch,
  sort,
  setSort,
  availableSorts,
  view,
  setView,
}: {
  model: FilterModel;
  browsing: boolean;
  catalog: CatalogModel;
  search: string;
  setSearch: (value: string) => void;
  sort: SortValue;
  setSort: (value: SortValue) => void;
  availableSorts: { label: string; value: SortValue }[];
  view: ViewValue;
  setView: (value: ViewValue) => void;
}) {
  const { filters, update, activeFilters, genres, years, formats, entries } = model;
  const [advanced, setAdvanced] = useState(false);
  return (
    <>
      {" "}
      <div
        className="grid grid-cols-[repeat(5,minmax(0,1fr))_42px] items-end gap-x-6 gap-y-4 max-[851px]:grid-cols-[repeat(2,minmax(0,1fr))_42px] min-[851px]:max-[1181px]:grid-cols-[repeat(3,minmax(0,1fr))_auto] max-[851px]:[&>:nth-child(3)]:col-span-2 max-[851px]:[&>:nth-child(5)]:col-span-2"
        ref={catalog.optionsRef}
      >
        <div className={cn(filterClass, "max-[851px]:col-span-2")}>
          <Label className="leading-normal" htmlFor="anime-search">
            Search
          </Label>
          <InputGroup className="h-[42px] w-full min-w-0 rounded-[6px] border-0 bg-(--panel) text-(--text-secondary) shadow-[0_4px_14px_var(--panel-shadow)] has-[[data-slot=input-group-control]:focus-visible]:ring-0 dark:bg-(--panel)">
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Search anime"
              id="anime-search"
              onChange={(event) => setSearch(event.target.value)}
              value={search}
            />
            {search ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label="Clear search"
                  onClick={() => setSearch("")}
                  size="icon-xs"
                >
                  <XIcon />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        </div>
        <GenreTagFilter
          filters={filters}
          genres={genres}
          options={catalog.options}
          update={update}
        />
        <CatalogSelectFilter
          id="anilist-year"
          label="Year"
          onValueChange={(year) => update({ year })}
          options={[
            { label: "Any", value: "any" },
            ...years.map((year) => ({ label: year, value: year })),
          ]}
          value={filters.year}
        />

        <CatalogSelectFilter
          id="anilist-season"
          label="Season"
          onValueChange={(season) => update({ season })}
          options={seasonOptions}
          value={filters.season}
        />

        <CatalogMultiSelectFilter
          id="anilist-format"
          label="Format"
          onValueChange={(selectedFormats) => update({ formats: selectedFormats })}
          options={formats.map((format) => ({ label: formatLabel(format), value: format }))}
          value={filters.formats}
        />

        <ActionTooltip>
          <Button
            aria-expanded={advanced}
            aria-label="More filters"
            className="text-muted-foreground hover:text-muted-foreground aria-expanded:text-muted-foreground data-[active=true]:text-primary size-[42px] bg-(--panel) shadow-[0_4px_14px_var(--panel-shadow)] hover:bg-(--panel) focus-visible:ring-0 aria-expanded:bg-(--panel) max-[851px]:col-start-3 max-[851px]:row-start-1 min-[851px]:max-[1181px]:col-start-4 min-[851px]:max-[1181px]:row-start-1 dark:hover:bg-(--panel)"
            data-active={advanced || activeFilters.length > 0}
            onClick={() => setAdvanced(!advanced)}
            size="icon"
            variant="ghost"
          >
            <SlidersHorizontalIcon />
          </Button>
        </ActionTooltip>
      </div>
      {advanced ? (
        <div className="grid grid-cols-4 items-end gap-x-6 gap-y-4 rounded-[10px] bg-(--panel) px-5 py-[18px] shadow-[0_10px_30px_var(--panel-shadow)] max-[851px]:grid-cols-2">
          <BrowseAdvancedFilters
            filters={filters}
            genres={genres}
            options={catalog.options}
            update={update}
          />
          {browsing
            ? null
            : (
                [
                  ["tracking", "Automation", trackingOptions],
                  ["progress", "Progress", progressOptions],
                ] as const
              ).map(([key, label, options]) => (
                <div className={filterClass} key={key}>
                  <Label className="leading-normal" htmlFor={`anilist-${key}`}>
                    {label}
                  </Label>
                  <OptionSelect
                    className={filterTriggerClass}
                    disabled={false}
                    id={`anilist-${key}`}
                    onValueChange={(value) => update({ [key]: value })}
                    options={options}
                    value={filters[key]}
                  />
                </div>
              ))}
        </div>
      ) : null}
      <div className="flex min-h-8 items-center justify-between gap-4">
        <fieldset
          aria-label="Active filters"
          className="group/active-filters flex min-w-0 flex-wrap items-center gap-3"
        >
          {activeFilters.length ? (
            <TagsIcon aria-hidden="true" className="text-muted-foreground mr-1 size-5 shrink-0" />
          ) : null}
          {activeFilters.map((filter) => (
            <Button
              aria-label={`Remove filter ${filter.label}`}
              className="group/chip h-[26px] gap-1.5 rounded-[5px] border-0 bg-(--anilist-accent) px-[9px] text-[12px] font-semibold text-(--anilist-accent-foreground) hover:bg-(--anilist-accent)/90"
              key={filter.key}
              onClick={filter.clear}
              title={`Remove ${filter.label}`}
            >
              {filter.label}
              <XIcon
                aria-hidden="true"
                className="-ml-1.5 size-3 w-0! stroke-3 opacity-0 [transition:width_0.15s_ease,margin-left_0.15s_ease,opacity_0.15s_ease] group-hover/chip:ml-0 group-hover/chip:w-3! group-hover/chip:opacity-100 group-focus-visible/chip:ml-0 group-focus-visible/chip:w-3! group-focus-visible/chip:opacity-100 motion-reduce:transition-none"
              />
            </Button>
          ))}
          {activeFilters.length ? (
            <Button
              className="bg-muted-foreground text-foreground hover:bg-muted-foreground/85 pointer-events-none h-[26px] gap-1.5 rounded-[5px] border-0 px-[9px] text-[12px] font-semibold opacity-0 group-focus-within/active-filters:pointer-events-auto group-focus-within/active-filters:opacity-100 group-hover/active-filters:pointer-events-auto group-hover/active-filters:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100"
              onClick={() => model.clear()}
            >
              Clear All
              <XIcon aria-hidden="true" className="text-background ml-0 size-3 stroke-3" />
            </Button>
          ) : null}
          <span className="text-muted-foreground ml-1.5 text-[12px]">
            {browsing && (catalog.loading || !catalog.data) ? "—" : entries.length}
            {browsing && catalog.data?.hasNextPage ? "+" : ""} title
            {entries.length === 1 ? "" : "s"}
          </span>
        </fieldset>
        <div className="flex shrink-0 items-center gap-1.5">
          <Select
            items={availableSorts}
            onValueChange={(value) => {
              if (value !== null) {
                setSort(value);
              }
            }}
            value={sort}
          >
            <SelectTrigger
              aria-label="Sort anime"
              className="gap-1.5 border-0 bg-transparent text-(--text-secondary) dark:bg-transparent dark:hover:bg-transparent"
              size="sm"
            >
              <ArrowUpDownIcon />
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="end" alignItemWithTrigger={false} className={selectMenuClass}>
              <SelectGroup>
                {availableSorts.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
          <span aria-hidden="true" className="mx-1 my-0 h-[18px] w-px bg-(--line)" />
          <fieldset aria-label="Layout" className="m-0 flex gap-0.5 border-0 p-0">
            {viewOptions.map((option) => {
              const Glyph = option.icon;
              return (
                <ActionTooltip key={option.value}>
                  <Button
                    aria-label={option.label}
                    aria-pressed={view === option.value}
                    className="text-muted-foreground hover:text-muted-foreground aria-pressed:text-primary"
                    onClick={() => setView(option.value)}
                    size="icon-sm"
                    variant="ghost"
                  >
                    <Glyph />
                  </Button>
                </ActionTooltip>
              );
            })}
          </fieldset>
        </div>
      </div>
    </>
  );
}
