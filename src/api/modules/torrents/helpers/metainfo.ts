import { createHash } from "node:crypto";

import { problem } from "elysia";
import parseTorrent, { toTorrentFile } from "parse-torrent";

type ParsedTorrent = Awaited<ReturnType<typeof parseTorrent>>;

export interface Metainfo extends ParsedTorrent {
  hybrid?: { pieceLayers: Uint8Array | null };
}

class V2OnlyError extends Error {}

const v2Topic = /[?&]xt=urn:btmh:/iu;
const v1Topic = /[?&]xt=urn:btih:/iu;
const [colon, dictionary, end, integer, list] = [0x3a, 0x64, 0x65, 0x69, 0x6c];

function stringBounds(bytes: Uint8Array, start: number) {
  const separator = bytes.indexOf(colon, start);
  const length = Number(Buffer.from(bytes.subarray(start, separator)).toString("latin1"));
  return { from: separator + 1, to: separator + 1 + length };
}

function valueEnd(bytes: Uint8Array, start: number) {
  let position = start;
  let depth = 0;
  do {
    const type = bytes[position];
    if (type === dictionary || type === list) {
      depth += 1;
      position += 1;
    } else if (type === end) {
      depth -= 1;
      position += 1;
    } else if (type === integer) {
      position = bytes.indexOf(end, position) + 1;
    } else {
      position = stringBounds(bytes, position).to;
    }
  } while (depth > 0 && position < bytes.length);
  return position;
}

function dictionaryValue(bytes: Uint8Array, name: string) {
  let position = 1;
  while (position < bytes.length && bytes[position] !== end) {
    const key = stringBounds(bytes, position);
    const to = valueEnd(bytes, key.to);
    if (Buffer.from(bytes.subarray(key.from, key.to)).toString("latin1") === name) {
      return { from: key.to, to };
    }
    position = to;
  }
  return null;
}

function dictionaryBytes(bytes: Uint8Array, name: string) {
  const bounds = dictionaryValue(bytes, name);
  return bounds && bytes.slice(bounds.from, bounds.to);
}

function digest(algorithm: "sha1" | "sha256", bytes: Uint8Array) {
  return createHash(algorithm).update(bytes).digest("hex");
}

function isPadding(file: { attr?: Uint8Array } | undefined) {
  return file?.attr !== undefined && Buffer.from(file.attr).includes("p");
}

export async function parseMetainfo(source: string | Uint8Array): Promise<Metainfo> {
  if (typeof source === "string") {
    if (v2Topic.test(source) && !v1Topic.test(source)) {
      throw new V2OnlyError("The magnet link has no BitTorrent v1 hash");
    }
    return await parseTorrent(source);
  }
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
  const files = (parsed.files ?? []).filter((_, index) => !isPadding(entries[index]));
  return {
    ...parsed,
    files,
    hybrid: { pieceLayers: dictionaryBytes(source, "piece layers") },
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
