import type { Settings } from "./settings-model";
import type { TorrentDetail } from "./types";

export function seedingStopReason(detail: TorrentDetail, defaults: Settings["seeding"]) {
  const ratio = detail.seeding.ratio ?? defaults.ratio;
  const minutes = detail.seeding.minutes ?? defaults.minutes;
  const inactive = detail.seeding.inactiveMinutes ?? defaults.inactiveMinutes;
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
