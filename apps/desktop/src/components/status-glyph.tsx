import type { TorrentStatus } from "../api/modules/torrents/helpers/types";
import type { IconName } from "./icon";
import { Icon } from "./icon";

export const glyphs: { [Status in TorrentStatus]: IconName } = {
  checking: "shield",
  downloading: "download",
  error: "alert",
  idle: "clock",
  metadata: "info",
  moving: "folder",
  paused: "pause",
  queued: "clock",
  seeding: "upload",
};

/** A status icon wrapped in a ring that fills with the torrent's verified progress. */
export function StatusGlyph({
  status,
  progress,
  size,
  title,
}: {
  status: TorrentStatus;
  progress: number | null;
  size: number;
  title?: string;
}) {
  const radius = size / 2 - 2;
  const circumference = 2 * Math.PI * radius;
  return (
    <span
      className="relative grid shrink-0 place-items-center rounded-full bg-(--status-soft) text-(--status)"
      data-status={status}
      style={{ height: size, width: size }}
      title={title}
    >
      <svg
        aria-hidden="true"
        className="absolute inset-0"
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        width={size}
      >
        <circle
          className="fill-none stroke-(--progress-track) stroke-[2.5]"
          cx={size / 2}
          cy={size / 2}
          r={radius}
        />
        <circle
          className="fill-none stroke-(--status) stroke-[2.5] transition-[stroke-dashoffset] duration-600 ease-[ease] [stroke-linecap:round]"
          cx={size / 2}
          cy={size / 2}
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - Math.min(1, Math.max(0, progress ?? 0)))}
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </svg>
      <Icon name={glyphs[status]} size={Math.round(size * 0.42)} />
    </span>
  );
}
