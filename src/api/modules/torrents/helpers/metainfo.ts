import { createHash } from "node:crypto";

import { problem } from "elysia";
import parseTorrent, { toTorrentFile } from "parse-torrent";

import { dictionaryBytes, dictionaryValue, valueEnd } from "../../../lib/bencode";

type ParsedTorrent = Awaited<ReturnType<typeof parseTorrent>>;

export interface Metainfo extends ParsedTorrent {
  hybrid?: { pieceLayers: Uint8Array | null; positions: number[] };
}

export const missingPieceLayersMessage =
  "The BitTorrent v2 piece layers of this hybrid torrent are missing. Tofu is asking peers for them. Its files and progress stay as they are until then.";

export const repeatedPaddingMessage =
  "Tofu cannot download this torrent yet: several of its padding files have the same name. Choose another version of this torrent.";

class V2OnlyError extends Error {}

const v2Topic = /[?&]xt=urn:btmh:/iu;
const v1Topic = /[?&]xt=urn:btih:/iu;
function digest(algorithm: "sha1" | "sha256", bytes: Uint8Array) {
  return createHash(algorithm).update(bytes).digest("hex");
}

function isPadding(file: { attr?: Uint8Array } | undefined) {
  return file?.attr !== undefined && Buffer.from(file.attr).includes("p");
}

export function hasPadding({ hybrid, info }: Metainfo, index: number) {
  return !hybrid && isPadding(info?.files?.[index]);
}

export function hasRepeatedPadding(parsed: Metainfo) {
  const paths = (parsed.files ?? [])
    .filter((_, index) => hasPadding(parsed, index))
    .map(({ path }) => path.toLowerCase());
  return new Set(paths).size < paths.length;
}

export function originalPaths({ hybrid, info }: Metainfo): string[] {
  const text = (part: Uint8Array) => Buffer.from(part).toString();
  const files: { attr?: Uint8Array; path: Uint8Array[] }[] = info?.files ?? [
    { path: [info?.name] },
  ];
  return files
    .filter((file) => !(hybrid && isPadding(file)))
    .map(({ path }) => path.map(text).join("/"));
}

export async function parseMetainfo(source: string | Uint8Array): Promise<Metainfo> {
  if (typeof source === "string") {
    if (v2Topic.test(source) && !v1Topic.test(source)) {
      throw new V2OnlyError("The magnet link has no BitTorrent v1 hash");
    }
    return await parseTorrent(source);
  }
  valueEnd(source, 0);
  const info = dictionaryBytes(source, "info");
  const version = info && dictionaryBytes(info, "meta version");
  if (!(info && version) || Buffer.from(version).toString("latin1") !== "i2e") {
    return await parseTorrent(source);
  }
  if (!dictionaryValue(info, "pieces")) {
    throw new V2OnlyError("The torrent has no BitTorrent v1 pieces");
  }
  const parsed = await parseTorrent(source);
  const entries: { attr?: Uint8Array }[] = parsed.info?.files ?? [];
  const listed = parsed.files ?? [];
  const positions = [...listed.keys()].filter((index) => !isPadding(entries[index]));
  const files = listed.filter((_, index) => !isPadding(entries[index]));
  const needsLayers = files.some(({ length }) => length > (parsed.pieceLength ?? 0));
  return {
    ...parsed,
    files,
    hybrid: {
      pieceLayers:
        dictionaryBytes(source, "piece layers") ?? (needsLayers ? null : Buffer.from("de")),
      positions,
    },
    infoBuffer: info,
    infoHash: digest("sha1", info),
    infoHashBuffer: undefined,
    infoHashV2: digest("sha256", info),
    length: files.reduce((total, file) => total + file.length, 0),
  };
}

export function encodeMetainfo(parsed: Metainfo) {
  if (!(parsed.hybrid && parsed.infoBuffer)) {
    return Buffer.from(toTorrentFile(parsed));
  }
  const envelope = toTorrentFile({ ...parsed, info: {} });
  const bounds = dictionaryValue(envelope, "info");
  const { pieceLayers } = parsed.hybrid;
  return Buffer.concat([
    envelope.subarray(0, bounds?.from),
    parsed.infoBuffer,
    ...(pieceLayers ? [Buffer.from("12:piece layers"), pieceLayers] : []),
    envelope.subarray(bounds?.to),
  ]);
}

export function invalidMetainfo(cause: unknown) {
  if (cause instanceof V2OnlyError) {
    return problem(422, {
      detail:
        "Tofu does not support torrents that only use BitTorrent v2 yet. Choose a v1 or hybrid version of this torrent.",
    });
  }
  return problem(400, {
    detail: "Invalid magnet link or .torrent file (BitTorrent v1 required)",
  });
}
