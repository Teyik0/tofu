"""Deterministic synthetic payloads and BitTorrent v1 metadata."""

import hashlib
import random
from dataclasses import dataclass
from pathlib import Path

CHUNK = 16 * 1024 * 1024


def bencode(value) -> bytes:
    if isinstance(value, int):
        return b"i%de" % value
    if isinstance(value, str):
        value = value.encode()
    if isinstance(value, bytes):
        return b"%d:%s" % (len(value), value)
    if isinstance(value, list):
        return b"l" + b"".join(map(bencode, value)) + b"e"
    if isinstance(value, dict):
        return b"d" + b"".join(bencode(k) + bencode(value[k]) for k in sorted(value)) + b"e"
    raise TypeError(type(value))


def bdecode(data: bytes, at: int = 0):
    kind = data[at : at + 1]
    if kind == b"i":
        end = data.index(b"e", at)
        return int(data[at + 1 : end]), end + 1
    if kind in (b"l", b"d"):
        items, at = [], at + 1
        while data[at : at + 1] != b"e":
            item, at = bdecode(data, at)
            items.append(item)
        if kind == b"l":
            return items, at + 1
        return dict(zip(items[::2], items[1::2])), at + 1
    colon = data.index(b":", at)
    end = colon + 1 + int(data[at:colon])
    return data[colon + 1 : end], end


@dataclass(frozen=True)
class Torrent:
    name: str
    info_hash: str
    size: int
    sha256: str
    directory: str
    announced: str
    """Metadata with the tracker, given to the measured client."""
    bare: str
    """The same info dictionary without a tracker, given to directed peers."""


def create(directory: Path, metadata: Path, name: str, size: int, piece: int, tracker: str, seed: int):
    directory.mkdir(parents=True, exist_ok=True)
    metadata.mkdir(parents=True, exist_ok=True)
    source = random.Random(seed)
    pieces, whole = [], hashlib.sha256()
    with (directory / name).open("wb") as output:
        remaining = size
        while remaining:
            block = source.randbytes(min(CHUNK, remaining))
            output.write(block)
            whole.update(block)
            pieces += [
                hashlib.sha1(block[at : at + piece]).digest() for at in range(0, len(block), piece)
            ]
            remaining -= len(block)
    info = {"length": size, "name": name, "piece length": piece, "pieces": b"".join(pieces)}
    announced, bare = metadata / f"{name}.torrent", metadata / f"{name}.bare.torrent"
    announced.write_bytes(bencode({"announce": tracker, "info": info}))
    bare.write_bytes(bencode({"info": info}))
    return Torrent(
        name,
        hashlib.sha1(bencode(info)).hexdigest(),
        size,
        whole.hexdigest(),
        str(directory),
        str(announced),
        str(bare),
    )


def file_sha256(path: Path) -> str:
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()
