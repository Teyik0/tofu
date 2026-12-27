import type { LibraryTorrent } from "../api/modules/torrents/helpers/projection";
import type { BulkAction, BulkResult } from "../api/modules/torrents/model";

const refusals: { [Action in BulkAction["action"]]: string } = {
  announce: "reannounced",
  category: "moved to this category",
  pause: "paused",
  remove: "removed",
  resume: "resumed",
  tags: "tagged",
  verify: "verified",
};

export interface LibraryReport {
  failures: { detail: string; id: string; name: string }[];
  message: string;
  tone: "error" | "info";
}

export function torrentCount(count: number) {
  return `${count.toLocaleString("en-US")} torrent${count === 1 ? "" : "s"}`;
}

export function bulkFailureReport(
  action: BulkAction["action"],
  results: BulkResult[],
  torrents: LibraryTorrent[],
): LibraryReport | null {
  const names = new Map(torrents.map((torrent) => [torrent.id, torrent.name]));
  const failures = results.flatMap((result) =>
    result.outcome === "failed"
      ? [{ detail: result.detail, id: result.id, name: names.get(result.id) ?? result.id }]
      : [],
  );
  return failures.length === 0
    ? null
    : {
        failures,
        message: `${failures.length.toLocaleString("en-US")} of ${torrentCount(results.length)} could not be ${refusals[action]}.`,
        tone: "error",
      };
}

const LISTED_FAILURES = 3;

export function describeFailures({ failures, message }: LibraryReport) {
  const listed = failures
    .slice(0, LISTED_FAILURES)
    .map(({ detail, name }) => `${name}: ${detail}`)
    .join(" ");
  const more = failures.length - LISTED_FAILURES;
  return `${message} ${listed}${more > 0 ? ` And ${more.toLocaleString("en-US")} more.` : ""}`;
}
