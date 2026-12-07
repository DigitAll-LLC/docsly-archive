import { Crc32 } from './crc32.js';
import { DocslyError, ErrorCode, fail } from './errors.js';

// A ZIP reader over a random-access source (SPEC.md §4): the central directory is read from the end,
// and an entry's bytes are read only when it is asked for.

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

const STORED = 0;
const DEFLATED = 8;
// The first read of an entry is small, so that looking at a file's first bytes does not decrypt a
// megabyte of it; later reads are large.
const FIRST_SLICE = 16 * 1024;
const READ_SLICE = 1024 * 1024;

const le16 = (b, o) => b[o] | (b[o + 1] << 8);
const le32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

function le64(b, o) {
  const value = le32(b, o) + le32(b, o + 4) * 2 ** 32;
  if (!Number.isSafeInteger(value)) fail(ErrorCode.BAD_ZIP, 'A ZIP64 field is out of range');
  return value;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

function decodeName(bytes) {
  try {
    return utf8.decode(bytes);
  } catch (e) {
    fail(ErrorCode.BAD_ZIP, 'An entry name is not valid UTF-8', e);
  }
}

/** SPEC.md §4.1: absolute names, `..`, backslashes and empty components are refused outright. */
function checkName(name) {
  const parts = name.split('/');
  if (name.includes('\\') || name.includes('\0') || name.startsWith('/') ||
      parts.some((p, i) => p === '..' || p === '.' || (p === '' && i !== parts.length - 1))) {
    fail(ErrorCode.BAD_ZIP, `Unsafe entry name: ${JSON.stringify(name)}`);
  }
}

async function findEnd(source) {
  if (source.size < 22) fail(ErrorCode.BAD_ZIP, 'Too short to be a ZIP file');
  const tailLength = Math.min(source.size, 22 + 0xffff);
  const tailStart = source.size - tailLength;
  const tail = await source.read(tailStart, tailLength);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (le32(tail, i) === EOCD && i + 22 + le16(tail, i + 20) === tail.length) {
      return { record: tail.subarray(i, i + 22), offset: tailStart + i };
    }
  }
  fail(ErrorCode.BAD_ZIP, 'No end of central directory record');
}

async function readDirectoryBounds(source) {
  const end = await findEnd(source);
  const r = end.record;
  let count = le16(r, 10);
  let size = le32(r, 12);
  let offset = le32(r, 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    if (end.offset < 20) fail(ErrorCode.BAD_ZIP, 'Missing ZIP64 locator');
    const locator = await source.read(end.offset - 20, 20);
    if (le32(locator, 0) !== ZIP64_LOCATOR) fail(ErrorCode.BAD_ZIP, 'Missing ZIP64 locator');
    const recordOffset = le64(locator, 8);
    if (recordOffset + 56 > source.size) fail(ErrorCode.BAD_ZIP, 'ZIP64 record out of range');
    const record = await source.read(recordOffset, 56);
    if (le32(record, 0) !== ZIP64_EOCD) fail(ErrorCode.BAD_ZIP, 'Missing ZIP64 end record');
    count = le64(record, 32);
    size = le64(record, 40);
    offset = le64(record, 48);
  } else if (le16(r, 4) !== 0 || le16(r, 6) !== 0) {
    fail(ErrorCode.UNSUPPORTED, 'Multi-part ZIP files are not supported');
  }
  if (offset + size > source.size) fail(ErrorCode.BAD_ZIP, 'Central directory out of range');
  return { count, size, offset };
}

function parseDirectory(bytes, count) {
  const records = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > bytes.length || le32(bytes, p) !== CENTRAL) fail(ErrorCode.BAD_ZIP, 'Damaged central directory');
    const flags = le16(bytes, p + 8);
    const method = le16(bytes, p + 10);
    const crc = le32(bytes, p + 16);
    let compressedSize = le32(bytes, p + 20);
    let size = le32(bytes, p + 24);
    const nameLength = le16(bytes, p + 28);
    const extraLength = le16(bytes, p + 30);
    const commentLength = le16(bytes, p + 32);
    let localOffset = le32(bytes, p + 42);
    const nameStart = p + 46;
    const extraStart = nameStart + nameLength;
    const next = extraStart + extraLength + commentLength;
    if (next > bytes.length) fail(ErrorCode.BAD_ZIP, 'Damaged central directory');

    // ZIP64 extended information: present fields appear in this fixed order.
    for (let x = extraStart; x + 4 <= extraStart + extraLength;) {
      const id = le16(bytes, x);
      const length = le16(bytes, x + 2);
      if (id === 0x0001) {
        let q = x + 4;
        const take = () => {
          if (q + 8 > x + 4 + length) fail(ErrorCode.BAD_ZIP, 'Short ZIP64 field');
          const v = le64(bytes, q);
          q += 8;
          return v;
        };
        if (size === 0xffffffff) size = take();
        if (compressedSize === 0xffffffff) compressedSize = take();
        if (localOffset === 0xffffffff) localOffset = take();
      }
      x += 4 + length;
    }

    const name = decodeName(bytes.subarray(nameStart, extraStart));
    p = next;
    if (name.endsWith('/')) continue;
    checkName(name);
    if (flags & 0x0001) fail(ErrorCode.UNSUPPORTED, `Entry ${name} is encrypted with ZIP encryption`);
    if (method !== STORED && method !== DEFLATED) {
      fail(ErrorCode.UNSUPPORTED, `Entry ${name} uses compression method ${method}`);
    }
    if (method === STORED && compressedSize !== size) fail(ErrorCode.BAD_ZIP, `Entry ${name} has inconsistent sizes`);
    records.push({ name, method, crc, compressedSize, size, localOffset });
  }
  return records;
}

/** SPEC.md §4.1: the iOS app puts every entry under one directory of its own naming. */
function stripWrapper(records) {
  if (records.length === 0) return;
  const first = records[0].name.split('/')[0];
  if (!records.every((r) => r.name.startsWith(first + '/'))) return;
  for (const r of records) r.name = r.name.slice(first.length + 1);
}

function verifying(entry) {
  const crc = new Crc32();
  let seen = 0;
  return new TransformStream({
    transform(bytes, controller) {
      seen += bytes.length;
      if (seen > entry.size) {
        controller.error(new DocslyError(ErrorCode.BAD_ZIP, `Entry ${entry.name} is longer than recorded`));
        return;
      }
      crc.update(bytes);
      controller.enqueue(bytes);
    },
    flush(controller) {
      if (seen !== entry.size) {
        controller.error(new DocslyError(ErrorCode.BAD_ZIP, `Entry ${entry.name} is shorter than recorded`));
      } else if (crc.digest() !== entry.crc) {
        controller.error(new DocslyError(ErrorCode.BAD_ZIP, `Entry ${entry.name} fails its checksum`));
      }
    },
  });
}

export async function openZip(source) {
  const bounds = await readDirectoryBounds(source);
  const records = parseDirectory(await source.read(bounds.offset, bounds.size), bounds.count);
  stripWrapper(records);

  const byName = new Map();
  for (const r of records) {
    if (byName.has(r.name)) fail(ErrorCode.BAD_ZIP, `Entry ${r.name} occurs twice`);
    byName.set(r.name, r);
  }

  async function dataOffset(entry) {
    if (entry.localOffset + 30 > source.size) fail(ErrorCode.BAD_ZIP, `Entry ${entry.name} is out of range`);
    const local = await source.read(entry.localOffset, 30);
    if (le32(local, 0) !== LOCAL) fail(ErrorCode.BAD_ZIP, `Entry ${entry.name} has no local header`);
    const start = entry.localOffset + 30 + le16(local, 26) + le16(local, 28);
    if (start + entry.compressedSize > source.size) fail(ErrorCode.BAD_ZIP, `Entry ${entry.name} is out of range`);
    return start;
  }

  function rawStream(entry) {
    let position;
    let end;
    let slice = FIRST_SLICE;
    return new ReadableStream({
      async start() {
        position = await dataOffset(entry);
        end = position + entry.compressedSize;
      },
      async pull(controller) {
        if (position >= end) {
          controller.close();
          return;
        }
        const n = Math.min(slice, end - position);
        slice = READ_SLICE;
        const bytes = await source.read(position, n);
        position += n;
        controller.enqueue(bytes);
      },
    }, { highWaterMark: 0 });
  }

  /** The entry's content, decompressed, with its length and CRC-32 checked as it streams. */
  function stream(entry) {
    let s = rawStream(entry);
    if (entry.method === DEFLATED) s = s.pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = s.pipeThrough(verifying(entry)).getReader();
    return new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (e) {
          controller.error(asZipError(e, entry));
        }
      },
      cancel: (reason) => reader.cancel(reason),
    }, { highWaterMark: 0 });
  }

  async function bytes(entry) {
    const out = new Uint8Array(entry.size);
    let at = 0;
    const reader = stream(entry).getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.set(value, at);
        at += value.length;
      }
    } catch (e) {
      throw asZipError(e, entry);
    }
    return out;
  }

  function get(name) {
    const entry = byName.get(name);
    if (!entry) fail(ErrorCode.MISSING_ENTRY, `The archive has no entry ${name}`);
    return entry;
  }

  return {
    entries: [...byName.values()],
    has: (name) => byName.has(name),
    get,
    stream: (name) => stream(get(name)),
    bytes: async (name) => bytes(get(name)),
  };
}

/** A failure inside DecompressionStream is a plain TypeError; callers get one error type. */
export function asZipError(e, entry) {
  if (e instanceof DocslyError) return e;
  return new DocslyError(ErrorCode.BAD_ZIP, `Entry ${entry.name} cannot be decompressed`, { cause: e });
}
