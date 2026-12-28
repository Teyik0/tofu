export type BencodeValue = number | Uint8Array | BencodeValue[] | BencodeDictionary;

export type BencodeDictionary = Map<string, BencodeValue>;

const [zero, colon, dictionary, end, integer, list] = [0x30, 0x3a, 0x64, 0x65, 0x69, 0x6c];
const lengthDigitsMax = 10;
const integerLengthMax = 32;
const nestingMax = 256;

function malformed(position: number) {
  return new Error(`Malformed bencoded data at byte ${position}`);
}

function stringBounds(bytes: Uint8Array, start: number) {
  let position = start;
  let length = 0;
  while (position < start + lengthDigitsMax) {
    const digit = (bytes[position] ?? colon) - zero;
    if (digit < 0 || digit > 9) {
      break;
    }
    length = length * 10 + digit;
    position += 1;
  }
  const from = position + 1;
  if (position === start || bytes[position] !== colon || from + length > bytes.length) {
    throw malformed(start);
  }
  return { from, to: from + length };
}

function integerEnd(bytes: Uint8Array, start: number) {
  const length = bytes.subarray(start, start + integerLengthMax).indexOf(end);
  if (length === -1) {
    throw malformed(start);
  }
  return start + length + 1;
}

export function valueEnd(bytes: Uint8Array, start: number) {
  let position = start;
  let depth = 0;
  do {
    const type = bytes[position];
    if (type === dictionary || type === list) {
      depth += 1;
      position += 1;
      if (depth > nestingMax) {
        throw malformed(position);
      }
    } else if (type === end && depth > 0) {
      depth -= 1;
      position += 1;
    } else if (type === integer) {
      position = integerEnd(bytes, position);
    } else {
      position = stringBounds(bytes, position).to;
    }
  } while (depth > 0);
  return position;
}

export function dictionaryValue(bytes: Uint8Array, name: string) {
  if (bytes[0] !== dictionary) {
    throw malformed(0);
  }
  let position = 1;
  while (bytes[position] !== end) {
    const key = stringBounds(bytes, position);
    const to = valueEnd(bytes, key.to);
    if (Buffer.from(bytes.subarray(key.from, key.to)).toString("latin1") === name) {
      return { from: key.to, to };
    }
    position = to;
  }
  return null;
}

export function dictionaryBytes(bytes: Uint8Array, name: string) {
  const bounds = dictionaryValue(bytes, name);
  return bounds && bytes.slice(bounds.from, bounds.to);
}

function decodeAt(bytes: Uint8Array, start: number): { to: number; value: BencodeValue } {
  const type = bytes[start];
  if (type === integer) {
    const to = integerEnd(bytes, start);
    const value = Number(Buffer.from(bytes.subarray(start + 1, to - 1)).toString("latin1"));
    if (!Number.isSafeInteger(value)) {
      throw malformed(start);
    }
    return { to, value };
  }
  if (type !== dictionary && type !== list) {
    const { from, to } = stringBounds(bytes, start);
    return { to, value: bytes.subarray(from, to) };
  }
  let position = start + 1;
  if (type === list) {
    const items: BencodeValue[] = [];
    while (bytes[position] !== end) {
      const item = decodeAt(bytes, position);
      items.push(item.value);
      position = item.to;
    }
    return { to: position + 1, value: items };
  }
  const entries: BencodeDictionary = new Map();
  while (bytes[position] !== end) {
    const key = stringBounds(bytes, position);
    const item = decodeAt(bytes, key.to);
    entries.set(Buffer.from(bytes.subarray(key.from, key.to)).toString("latin1"), item.value);
    position = item.to;
  }
  return { to: position + 1, value: entries };
}

export function decodeDictionary(bytes: Uint8Array): BencodeDictionary {
  valueEnd(bytes, 0);
  const { value } = decodeAt(bytes, 0);
  if (!(value instanceof Map)) {
    throw malformed(0);
  }
  return value;
}
