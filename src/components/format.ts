import { useSyncExternalStore } from "react";

import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import type { TorrentStatus, TorrentStorageIssue } from "../api/modules/torrents/helpers/types";

// Server (Bun) and browser ICU join date and time differently ("," vs "at"); compose the parts so hydration matches.
const dateOptions = {
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  month: "short",
  year: "numeric",
} as const;
const dateFormatters = {
  local: new Intl.DateTimeFormat("en-US", dateOptions),
  utc: new Intl.DateTimeFormat("en-US", { ...dateOptions, timeZone: "UTC" }),
};
const subscribeNever = () => () => undefined;
/** The server cannot know the viewer's time zone: it renders UTC, and the hydrated page switches to local time. */
export function useDateZone() {
  return useSyncExternalStore(
    subscribeNever,
    () => "local" as const,
    () => "utc" as const,
  );
}
export function bytes(value: number | null) {
  if (value === null || !Number.isFinite(value)) {
    return "—";
  }
  if (value === 0) {
    return "0 B";
  }
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const index = Math.min(
    Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)),
    units.length - 1,
  );
  return `${(value / 1024 ** index).toLocaleString("en-US", { maximumFractionDigits: index > 1 ? 2 : 0 })} ${units[index]}`;
}
export function speed(value: number) {
  return `${bytes(Math.max(0, value))}/s`;
}
export function percent(value: number | null) {
  if (value === null) {
    return "—";
  }
  return `${(value * 100).toLocaleString("en-US", { maximumFractionDigits: 1 })} %`;
}
export function duration(seconds: number | null) {
  if (seconds === null || !Number.isFinite(seconds)) {
    return "—";
  }
  if (seconds < 1) {
    return "0 s";
  }
  if (seconds < 60) {
    return `${Math.ceil(seconds)} s`;
  }
  if (seconds < 3600) {
    return `${Math.floor(seconds / 60)} min ${Math.floor(seconds % 60)} s`;
  }
  if (seconds < 86_400) {
    return `${Math.floor(seconds / 3600)} h ${Math.floor((seconds % 3600) / 60)} min`;
  }
  return `${Math.floor(seconds / 86_400)} d ${Math.floor((seconds % 86_400) / 3600)} h`;
}
export function date(value: number | null, zone: keyof typeof dateFormatters) {
  if (!value) {
    return "—";
  }
  const part = Object.fromEntries(
    dateFormatters[zone].formatToParts(value).map(({ type, value: text }) => [type, text]),
  );
  return `${part.month} ${part.day}, ${part.year}, ${part.hour}:${part.minute} ${part.dayPeriod}${zone === "utc" ? " UTC" : ""}`;
}
export function ratio(value: number | null) {
  return value === null
    ? "—"
    : value.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 });
}
export const statusLabels: { [Status in TorrentStatus]: string } = {
  checking: "Verification",
  downloading: "Downloading",
  error: "Error",
  idle: "Waiting for peers",
  metadata: "Metadata",
  moving: "Moving",
  paused: "Paused",
  queued: "Queued",
  seeding: "Seeding",
};

const storageLabels: { [Kind in TorrentStorageIssue["kind"]]: string } = {
  "invalid-path": "Unsafe file path",
  "io-error": "Storage error",
  "missing-files": "Files missing",
  "modified-files": "Files changed",
  "no-space": "Disk full",
  "permission-denied": "Storage access denied",
  "storage-unavailable": "Storage unavailable",
  "unfinished-operation": "Unfinished file operation",
};

export function repairLabel({ kind }: Pick<TorrentStorageIssue, "kind">) {
  return kind === "missing-files" || kind === "modified-files"
    ? "Repair download"
    : "Retry storage";
}

export const waitingToSeedReason =
  "Waiting to seed: Tofu shares a limited number of torrents at once. This one starts when another one stops.";

const waitingToCheckReason =
  "Queued: Tofu checks the files of a few torrents at a time. This one starts by itself.";

export function waitingReason({
  progress,
  status,
  waitingToSeed,
}: Pick<LibraryTorrent, "progress" | "status" | "waitingToSeed">) {
  if (waitingToSeed) {
    return waitingToSeedReason;
  }
  return status === "queued" && progress === 1 ? waitingToCheckReason : null;
}

export function torrentStatusLabel(
  torrent: Pick<LibraryTorrent, "status" | "storageIssue"> &
    Partial<Pick<LibraryTorrent, "waitingToSeed">>,
) {
  if (torrent.waitingToSeed) {
    return "Waiting to seed";
  }
  if (!torrent.storageIssue || torrent.status === "checking" || torrent.status === "moving") {
    return statusLabels[torrent.status];
  }
  const label = storageLabels[torrent.storageIssue.kind];
  return torrent.status === "paused" ? `Paused · ${label}` : label;
}
const relativeFormatter = new Intl.RelativeTimeFormat("en-US", { numeric: "auto" });
/** "in 12 minutes", "3 hours ago"; null stays "—". */
export function relative(value: number | null, now: number) {
  if (value === null) {
    return "—";
  }
  const seconds = (value - now) / 1000;
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
  ];
  for (const [unit, size] of units) {
    if (Math.abs(seconds) >= size) {
      return relativeFormatter.format(Math.round(seconds / size), unit);
    }
  }
  return seconds >= 0 ? "in less than a minute" : "just now";
}

// The first season, episode, year or resolution marker after the title ends a release name, so a
// title that is itself a year ("1923.S01E01") is kept.
export const RELEASE_MARKER =
  /(?:[\s._[(-])(?:S\d{1,2}(?:E\d{1,3})?|(?:19|20)\d{2}|\d{3,4}p)(?=$|[\s._\])-])/iu;
