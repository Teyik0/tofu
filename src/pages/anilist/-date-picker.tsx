import {
  CalendarIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsLeftIcon,
  ChevronsRightIcon,
} from "lucide-react";
import { useState } from "react";

import type { AniListDate } from "../../api/modules/anilist/model";
import { Button } from "../../components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover";
import { ClearButton } from "./-browse-filters";

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const monthName = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });

function pad(value: number) {
  return String(value).padStart(2, "0");
}

export function formatAniListDate(date: AniListDate | undefined) {
  if (!date?.year) {
    return null;
  }
  return [String(date.year), date.month ? pad(date.month) : null, date.day ? pad(date.day) : null]
    .filter((part) => part !== null)
    .join("-");
}

function calendarDays(year: number, month: number) {
  const first = new Date(Date.UTC(year, month - 1, 1));
  const start = Date.UTC(year, month - 1, 1 - first.getUTCDay());
  return Array.from({ length: 42 }, (_, index) => new Date(start + index * 86_400_000));
}

export function AniListDatePicker({
  id,
  label,
  value,
  disabled,
  change,
}: {
  id: string;
  label: string;
  value: AniListDate | undefined;
  disabled: boolean;
  change: (value: AniListDate) => void;
}) {
  const today = new Date();
  const [open, setOpen] = useState(false);
  const initial = () => ({
    month: value?.month ?? today.getMonth() + 1,
    year: value?.year ?? today.getFullYear(),
  });
  const [visible, setVisible] = useState(initial);
  const shift = (months: number) =>
    setVisible((current) => {
      const index = current.year * 12 + current.month - 1 + months;
      return { month: (index % 12) + 1, year: Math.floor(index / 12) };
    });
  const formatted = formatAniListDate(value);
  return (
    <div className="relative min-w-0" data-selected={formatted !== null}>
      <Popover
        onOpenChange={(next) => {
          if (next) {
            setVisible(initial());
          }
          setOpen(next);
        }}
        open={open}
      >
        <PopoverTrigger
          aria-label={`${label}: ${formatted ?? "not set"}`}
          className="[&>span]:text-foreground [&>svg]:text-muted-foreground flex h-[42px] min-h-[42px] w-full cursor-pointer items-center gap-[10px] rounded-[6px] border-0 bg-(--panel) px-[14px] text-left text-[14px] text-(--text-secondary) tabular-nums shadow-[0_4px_14px_var(--panel-shadow)] focus-visible:shadow-none focus-visible:outline-2 focus-visible:outline-offset-0 focus-visible:outline-(--ring) focus-visible:outline-solid disabled:!cursor-not-allowed disabled:!opacity-50 [&>svg]:size-4 [&>svg]:shrink-0"
          disabled={disabled}
          id={id}
        >
          <CalendarIcon aria-hidden="true" />
          <span>{formatted ?? ""}</span>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-[340px] gap-2 rounded-[6px] bg-(--panel) px-4 pt-[18px] pb-[14px] text-(--text-secondary) shadow-[0_10px_30px_var(--panel-shadow)] ring-0 [--anilist-accent-foreground:var(--primary-foreground)] [--anilist-accent:var(--primary)]"
          sideOffset={8}
        >
          <div className="[&_[data-slot=button]]:text-muted-foreground grid grid-cols-[auto_auto_1fr_auto_auto] items-center gap-0.5">
            {(
              [
                ["Previous year", -12, ChevronsLeftIcon],
                ["Previous month", -1, ChevronLeftIcon],
              ] as const
            ).map(([name, months, Icon]) => (
              <Button
                aria-label={name}
                key={name}
                onClick={() => shift(months)}
                size="icon-sm"
                variant="ghost"
              >
                <Icon />
              </Button>
            ))}
            <strong aria-live="polite" className="text-foreground text-center text-[16px]">
              {visible.year}{" "}
              <span className="ml-1.5">
                {monthName.format(new Date(Date.UTC(visible.year, visible.month - 1)))}
              </span>
            </strong>
            {(
              [
                ["Next month", 1, ChevronRightIcon],
                ["Next year", 12, ChevronsRightIcon],
              ] as const
            ).map(([name, months, Icon]) => (
              <Button
                aria-label={name}
                key={name}
                onClick={() => shift(months)}
                size="icon-sm"
                variant="ghost"
              >
                <Icon />
              </Button>
            ))}
          </div>
          <div className="grid grid-cols-7 gap-y-0.5">
            {weekdays.map((weekday) => (
              <span
                aria-hidden="true"
                className="border-border text-muted-foreground mb-1.5 border-b py-[10px] text-center text-[12px] font-semibold"
                key={weekday}
              >
                {weekday}
              </span>
            ))}
            {calendarDays(visible.year, visible.month).map((day) => {
              const date = {
                day: day.getUTCDate(),
                month: day.getUTCMonth() + 1,
                year: day.getUTCFullYear(),
              };
              return (
                <button
                  aria-label={`${date.year}-${pad(date.month)}-${pad(date.day)}`}
                  aria-pressed={
                    value?.year === date.year &&
                    value.month === date.month &&
                    value.day === date.day
                  }
                  className="data-[outside=true]:text-muted-foreground [&:hover]:bg-background [&:hover]:text-foreground size-9 justify-self-center rounded-full text-[13px] text-(--text-secondary) tabular-nums ![transition:background-color_120ms,color_120ms] focus-visible:!-outline-offset-2 data-[outside=true]:opacity-60 data-[today=true]:font-bold data-[today=true]:text-(--anilist-accent) [&[aria-pressed=true]]:bg-(--anilist-accent) [&[aria-pressed=true]]:text-(--anilist-accent-foreground) [&[aria-pressed=true]]:opacity-100"
                  data-outside={date.month !== visible.month}
                  data-today={
                    date.year === today.getFullYear() &&
                    date.month === today.getMonth() + 1 &&
                    date.day === today.getDate()
                  }
                  key={day.getTime()}
                  onClick={() => {
                    change(date);
                    setOpen(false);
                  }}
                  type="button"
                >
                  {date.day}
                </button>
              );
            })}
          </div>
        </PopoverContent>
      </Popover>
      {formatted === null || disabled ? null : (
        <ClearButton
          label={label.toLowerCase()}
          onClick={() => change({ day: null, month: null, year: null })}
        />
      )}
    </div>
  );
}
