import { ErrorCode, fail } from './errors.js';
import { checkRange } from './source.js';

// SPEC.md §2.
export const MAGIC = new Uint8Array([0x44, 0x4f, 0x43, 0x53, 0x50, 0x33]); // "DOCSP3"
export const HEADER_SIZE = 38;
export const TAG_SIZE = 16;
export const MAX_ITERATIONS = 10_000_000;
export const MAX_CHUNK_SIZE = 64 * 1024 * 1024;

// SPEC.md §2.5. Not a secret: it is what an archive shared without a password is sealed with.
export const OPEN_PASSPHRASE = 'docsly-open-archive-v1';
export const OPEN_ITERATIONS = 1;

const CACHE_BYTES = 32 * 1024 * 1024;

export function subtle() {
  const s = globalThis.crypto?.subtle;
  if (!s) fail(ErrorCode.UNSUPPORTED, 'Web Crypto is not available (a browser page must be served over HTTPS or from localhost)');
  return s;
}

export function startsWith(bytes, magic) {
  if (bytes.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) return false;
  return true;
}

export function readUint32(bytes, offset) {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function uint32(value) {
  return new Uint8Array([value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]);
}

export function checkIterations(iterations) {
  if (iterations < 1 || iterations > MAX_ITERATIONS) {
    fail(ErrorCode.BAD_HEADER, `Iteration count ${iterations} is outside 1..${MAX_ITERATIONS}`);
  }
}

/** PBKDF2-HMAC-SHA256 over the UTF-8 passphrase, as an AES-256-GCM key (SPEC.md §2.2). */
export async function deriveKey(passphrase, salt, iterations) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    fail(ErrorCode.PASSPHRASE_REQUIRED, 'A passphrase is required');
  }
  const s = subtle();
  const material = await s.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return s.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
}

export function parseHeader(header) {
  if (header.length < HEADER_SIZE || !startsWith(header, MAGIC)) {
    fail(ErrorCode.NOT_AN_ARCHIVE, 'Not a DOCSP3 archive');
  }
  const iterations = readUint32(header, 6);
  checkIterations(iterations);
  const chunkSize = readUint32(header, 26);
  if (chunkSize < 1 || chunkSize > MAX_CHUNK_SIZE) {
    fail(ErrorCode.BAD_HEADER, `Chunk size ${chunkSize} is outside 1..${MAX_CHUNK_SIZE}`);
  }
  return {
    iterations,
    salt: header.slice(10, 26),
    chunkSize,
    baseNonce: header.slice(30, 38),
  };
}

/**
 * The geometry of the chunk sequence (SPEC.md §2.4), computed from the file size alone, so that a
 * truncated or padded file is refused before any key is derived.
 */
export function layout(fileSize, chunkSize) {
  const body = fileSize - HEADER_SIZE;
  if (body < TAG_SIZE) fail(ErrorCode.TRUNCATED, 'The archive holds no complete chunk');
  const sealedSize = chunkSize + TAG_SIZE;
  const count = Math.ceil(body / sealedSize);
  const lastSealed = body - (count - 1) * sealedSize;
  if (lastSealed < TAG_SIZE) fail(ErrorCode.TRUNCATED, 'The last chunk is shorter than its tag');
  if (count > 2 ** 32) fail(ErrorCode.BAD_HEADER, 'Too many chunks for a 32-bit index');
  return { sealedSize, count, plainSize: body - count * TAG_SIZE };
}

/**
 * Opens a DOCSP3 archive as a source of its plaintext.
 *
 * The last chunk is authenticated here, before this returns: that is what rejects a wrong passphrase
 * and an archive cut short at a chunk boundary up front. Every other chunk is authenticated when it
 * is first read, and no byte of a chunk is returned before its tag has been checked.
 */
export async function openDocsp3(source, passphrase) {
  const header = parseHeader(await source.read(0, Math.min(HEADER_SIZE, source.size)));
  const { sealedSize, count, plainSize } = layout(source.size, header.chunkSize);
  const key = await deriveKey(passphrase, header.salt, header.iterations);

  const cacheLimit = Math.max(2, Math.floor(CACHE_BYTES / header.chunkSize));
  const cache = new Map();

  async function decryptChunk(index) {
    const start = HEADER_SIZE + index * sealedSize;
    const length = index === count - 1 ? source.size - start : sealedSize;
    const sealed = await source.read(start, length);
    const iv = new Uint8Array(12);
    iv.set(header.baseNonce, 0);
    iv.set(uint32(index), 8);
    const aad = new Uint8Array(5);
    aad.set(uint32(index), 0);
    aad[4] = index === count - 1 ? 1 : 0;
    try {
      return new Uint8Array(await subtle().decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, key, sealed));
    } catch (e) {
      fail(ErrorCode.AUTH_FAILED, 'Wrong passphrase, or the archive is damaged', e);
    }
  }

  function chunk(index) {
    let entry = cache.get(index);
    if (entry) {
      cache.delete(index);
    } else {
      const pending = decryptChunk(index);
      // A failed chunk must not stay cached as a rejected promise standing in for its bytes.
      pending.catch(() => { if (cache.get(index) === pending) cache.delete(index); });
      entry = pending;
    }
    cache.set(index, entry);
    while (cache.size > cacheLimit) cache.delete(cache.keys().next().value);
    return entry;
  }

  const expected = (index) => (index === count - 1 ? plainSize - index * header.chunkSize : header.chunkSize);

  async function checkedChunk(index) {
    const plain = await chunk(index);
    // A short chunk in the middle would shift every later offset, so its length is checked.
    if (plain.length !== expected(index)) fail(ErrorCode.BAD_HEADER, `Chunk ${index} has the wrong length`);
    return plain;
  }

  await checkedChunk(count - 1);

  return {
    size: plainSize,
    iterations: header.iterations,
    chunkCount: count,

    async read(offset, length) {
      checkRange(offset, length, plainSize);
      const out = new Uint8Array(length);
      let written = 0;
      while (written < length) {
        const position = offset + written;
        const index = Math.floor(position / header.chunkSize);
        const plain = await checkedChunk(index);
        const from = position - index * header.chunkSize;
        const n = Math.min(plain.length - from, length - written);
        out.set(plain.subarray(from, from + n), written);
        written += n;
      }
      return out;
    },

    /** Authenticates every chunk. Reading the whole archive does the same as a side effect. */
    async verify(onProgress) {
      for (let i = 0; i < count; i++) {
        await checkedChunk(i);
        onProgress?.(i + 1, count);
      }
    },
  };
}
