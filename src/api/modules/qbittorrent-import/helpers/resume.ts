import type { BencodeDictionary, BencodeValue } from "../../../lib/bencode";
import { decodeDictionary, dictionaryBytes } from "../../../lib/bencode";
import type { FilePriority } from "../../torrents/helpers/types";
export interface ClientRecord {
  category: string;
  finalPath: string;
  finished: boolean;
  firstLastPriority: boolean;
  forceStart: boolean;
  inactiveSeedingTimeLimit: number;
  name: string;
  ratioLimit: number;
  seedingTimeLimit: number;
  shareLimitAction: string;
  shareLimitsMode: string;
  stopped: boolean;
  tags: string[];
}

export interface ResumeSource {
  client: (resume: BencodeDictionary) => ClientRecord;
  id: string;
  metadata: Uint8Array | null;
  resume: Uint8Array;
}

const globalLimit = -2;
const downloadedBit = 1;
const defaultChoices = new Set(["", "Default"]);

export function text(value: BencodeValue | undefined) {
  return value instanceof Uint8Array ? Buffer.from(value).toString("utf8") : "";
}

export function integerOf(value: BencodeValue | undefined, fallback = 0) {
  return typeof value === "number" ? value : fallback;
}

function listOf(value: BencodeValue | undefined) {
  return Array.isArray(value) ? value : [];
}

function milliseconds(seconds: number) {
  return seconds > 0 ? seconds * 1000 : null;
}

function rateLimit(value: BencodeValue | undefined) {
  const limit = integerOf(value, -1);
  return limit > 0 ? limit : -1;
}

function seedingLimit(value: number) {
  if (value === globalLimit) {
    return null;
  }
  return value < 0 ? -1 : value;
}

function filePriority(value: BencodeValue): FilePriority {
  const priority = integerOf(value, 1);
  if (priority === 0) {
    return "skip";
  }
  return priority > 4 ? "high" : "normal";
}
export function folderClient(resume: BencodeDictionary): ClientRecord {
  const ratio = resume.get("qBt-ratioLimit");
  const paused = integerOf(resume.get("paused")) !== 0;
  const automatic = integerOf(resume.get("auto_managed")) !== 0;
  return {
    category: text(resume.get("qBt-category")),
    finalPath: text(resume.get("qBt-savePath")),
    finished: integerOf(resume.get("qBt-seedStatus")) !== 0,
    firstLastPriority: integerOf(resume.get("qBt-firstLastPiecePriority")) !== 0,
    forceStart: !(paused || automatic),
    inactiveSeedingTimeLimit: integerOf(resume.get("qBt-inactiveSeedingTimeLimit"), globalLimit),
    name: text(resume.get("qBt-name")),
    ratioLimit: typeof ratio === "number" ? ratio / 1000 : Number(text(ratio) || globalLimit),
    seedingTimeLimit: integerOf(resume.get("qBt-seedingTimeLimit"), globalLimit),
    shareLimitAction: text(resume.get("qBt-shareLimitAction")),
    shareLimitsMode: text(resume.get("qBt-shareLimitsMode")),
    stopped: paused && !automatic,
    tags: listOf(resume.get("qBt-tags")).map(text),
  };
}
function lostSettings(client: ClientRecord) {
  return [
    ...(defaultChoices.has(client.shareLimitAction) || client.shareLimitAction === "Stop"
      ? []
      : ["Tofu stops this torrent at its seeding limit instead of removing or super seeding it."]),
    ...(client.shareLimitsMode === "MatchAll"
      ? ["Tofu stops at the first seeding limit reached, not when all of them are."]
      : []),
  ];
}

export function resumedTorrent(source: ResumeSource) {
  const resume = decodeDictionary(source.resume);
  const client = source.client(resume);
  const info = resume.has("info") ? dictionaryBytes(source.resume, "info") : null;
  const pieces = resume.get("pieces");
  return {
    activeSeconds: integerOf(resume.get("active_time")),
    addedAt: milliseconds(integerOf(resume.get("added_time"))),
    category: client.category || null,
    completedAt: milliseconds(integerOf(resume.get("completed_time"))),
    downloadLimit: rateLimit(resume.get("download_rate_limit")),
    filePriorities: listOf(resume.get("file_priority")).map(filePriority),
    finalPath: client.finalPath,
    firstLastPriority: client.firstLastPriority,
    forceStart: client.forceStart,
    id: source.id,
    lastTransferAt: milliseconds(
      Math.max(integerOf(resume.get("last_download")), integerOf(resume.get("last_upload"))),
    ),
    magnet:
      resume.has("info-hash") || !resume.has("info-hash2")
        ? `magnet:?xt=urn:btih:${source.id}`
        : null,
    mappedFiles: listOf(resume.get("mapped_files")).map(text),
    metadata:
      source.metadata ?? (info && Buffer.concat([Buffer.from("d4:info"), info, Buffer.from("e")])),
    name: client.name || text(resume.get("name")) || null,
    notes: lostSettings(client),
    pieces: {
      format: integerOf(resume.get("file-version"), 1),
      have: pieces instanceof Uint8Array ? pieces : new Uint8Array(),
      seedMode: integerOf(resume.get("seed_mode")) !== 0,
    },
    received: integerOf(resume.get("total_downloaded")),
    savePath: text(resume.get("save_path")),
    seeding: {
      action: defaultChoices.has(client.shareLimitAction) ? null : ("pause" as const),
      inactiveMinutes: seedingLimit(client.inactiveSeedingTimeLimit),
      minutes: seedingLimit(client.seedingTimeLimit),
      ratio: seedingLimit(client.ratioLimit),
    },
    seedSeconds: integerOf(resume.get("seeding_time")),
    stopped: client.stopped,
    strategy:
      integerOf(resume.get("sequential_download")) === 0
        ? ("rarest" as const)
        : ("sequential" as const),
    superSeeding: integerOf(resume.get("super_seeding")) !== 0,
    tags: client.tags.filter(Boolean),
    trackers: listOf(resume.get("trackers")).flatMap(listOf).map(text).filter(Boolean),
    uploaded: integerOf(resume.get("total_uploaded")),
    uploadLimit: rateLimit(resume.get("upload_rate_limit")),
  };
}

export type ResumedTorrent = ReturnType<typeof resumedTorrent>;

export function everyPiece({ pieces: { format, have, seedMode } }: ResumedTorrent, count: number) {
  if (have.length === 0) {
    return seedMode;
  }
  if (format === 1) {
    // biome-ignore lint/suspicious/noBitwiseOperators: Each byte holds the flags of one piece.
    return have.length === count && have.every((piece) => (piece & downloadedBit) !== 0);
  }
  const lastByte = (0xff_00 / 2 ** (count % 8 || 8)) % 256;
  return (
    format === 2 &&
    have.length === Math.ceil(count / 8) &&
    have.every((byte, index) => byte === (index === have.length - 1 ? lastByte : 0xff))
  );
}
