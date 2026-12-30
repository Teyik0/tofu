import type { Destination } from "../../destinations/model";
import type { SeedingRule, Settings } from "./settings-model";
import type { LimitRemoval, TorrentDetail } from "./types";

type TrackerRules = Settings["trackerSeeding"];

function matchingRule(trackers: TorrentDetail["trackers"], rules: TrackerRules) {
  for (const { url } of trackers) {
    const host = URL.parse(url)?.hostname.toLowerCase() ?? "";
    const [rule] = rules
      .filter((item) => host === item.host || host.endsWith(`.${item.host}`))
      .toSorted((one, other) => other.host.length - one.host.length);
    if (rule) {
      return rule;
    }
  }
}

const matches = new WeakMap<
  TorrentDetail["trackers"],
  { rule: TrackerRules[number] | undefined; rules: TrackerRules }
>();

function trackerRule({ trackers }: Pick<TorrentDetail, "trackers">, rules: TrackerRules) {
  if (rules.length === 0) {
    return;
  }
  const known = matches.get(trackers);
  if (known?.rules === rules) {
    return known.rule;
  }
  const rule = matchingRule(trackers, rules);
  matches.set(trackers, { rule, rules });
  return rule;
}

export type SeedingSettings = Pick<Settings, "seeding" | "trackerSeeding">;

export function seedingGoal(
  detail: Pick<TorrentDetail, "categoryId" | "destinationId" | "seeding" | "trackers">,
  destinations: Pick<Map<string, Destination>, "get">,
  settings: SeedingSettings,
) {
  const tracker = trackerRule(detail, settings.trackerSeeding);
  const category = destinations.get(detail.categoryId ?? detail.destinationId);
  const rules: { limits: SeedingRule | null | undefined; rule: LimitRemoval["rule"] }[] = [
    { limits: detail.seeding, rule: { from: "torrent", name: null } },
    { limits: tracker?.limits, rule: { from: "tracker", name: tracker?.host ?? null } },
    { limits: category?.seeding, rule: { from: "category", name: category?.name ?? null } },
  ];
  const resolve = <Field extends keyof SeedingRule>(field: Field) => {
    for (const { limits, rule } of rules) {
      const value = limits?.[field] ?? null;
      if (value !== null) {
        return { ...rule, value };
      }
    }
    return { from: "server" as const, name: null, value: settings.seeding[field] };
  };
  return {
    action: resolve("action"),
    inactiveMinutes: resolve("inactiveMinutes"),
    minutes: resolve("minutes"),
    ratio: resolve("ratio"),
  };
}

export type SeedingGoal = ReturnType<typeof seedingGoal>;

export function seedingStopReason(
  detail: Pick<TorrentDetail, "ratio" | "seedIdleSeconds" | "seedSeconds">,
  goal: SeedingGoal,
) {
  const ratio = goal.ratio.value;
  const minutes = goal.minutes.value;
  const inactive = goal.inactiveMinutes.value;
  if (ratio >= 0 && detail.ratio !== null && detail.ratio >= ratio) {
    return "ratio";
  }
  if (minutes >= 0 && detail.seedSeconds >= minutes * 60) {
    return "time";
  }
  if (inactive >= 0 && detail.seedIdleSeconds >= inactive * 60) {
    return "inactive";
  }
  return null;
}

export function queuedTransfers(
  candidates: { id: string; complete: boolean; eligible: boolean; forceStart: boolean }[],
  settings: Settings["queue"],
  startedMax: number,
) {
  const queued = new Set<string>();
  const active = { downloads: 0, seeds: 0, total: 0 };
  for (const torrent of candidates) {
    if (!(settings.enabled && torrent.eligible) || torrent.forceStart) {
      continue;
    }
    const category = torrent.complete ? "seeds" : "downloads";
    const limit = torrent.complete ? settings.maxSeeds : settings.maxDownloads;
    if (
      (limit >= 0 && active[category] >= limit) ||
      (settings.maxActive >= 0 && active.total >= settings.maxActive)
    ) {
      queued.add(torrent.id);
    } else {
      active[category] += 1;
      active.total += 1;
    }
  }
  const started = candidates.filter(({ eligible, id }) => eligible && !queued.has(id));
  if (started.length > startedMax) {
    const byNeed = [
      ...started.filter(({ forceStart }) => forceStart),
      ...started.filter(({ complete, forceStart }) => !(complete || forceStart)),
      ...started.filter(({ complete, forceStart }) => complete && !forceStart),
    ];
    for (const { id } of byNeed.slice(startedMax)) {
      queued.add(id);
    }
  }
  return queued;
}

/** Overnight windows belong to the day on which they start, in the server's local time. */
export function alternateSpeedActive(settings: Settings["alternateSpeed"], now: number) {
  if (settings.enabled) {
    return true;
  }
  if (!settings.scheduleEnabled) {
    return false;
  }
  const local = new Date(now);
  const minute = local.getHours() * 60 + local.getMinutes();
  const [startHour = 0, startMinute = 0] = settings.start.split(":").map(Number);
  const [endHour = 0, endMinute = 0] = settings.end.split(":").map(Number);
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  if (start < end) {
    return settings.days.includes(local.getDay()) && minute >= start && minute < end;
  }
  if (start === end) {
    return settings.days.includes(local.getDay());
  }
  return (
    (minute >= start && settings.days.includes(local.getDay())) ||
    (minute < end && settings.days.includes((local.getDay() + 6) % 7))
  );
}
