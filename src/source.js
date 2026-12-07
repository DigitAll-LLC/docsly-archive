import { ErrorCode, fail } from './errors.js';

/**
 * A source is random-access, read-only bytes:
 *
 *   { size: number, read(offset: number, length: number): Promise<Uint8Array> }
 *
 * read() returns exactly `length` bytes or throws. Archives are read this way, rather than loaded,
 * so that a multi-gigabyte file costs a few chunks of memory and not its size.
 */

export function bytesSource(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return {
    size: data.length,
    async read(offset, length) {
      checkRange(offset, length, data.length);
      return data.subarray(offset, offset + length);
    },
  };
}

/** A File or Blob, in a browser or in Node. */
export function blobSource(blob) {
  return {
    size: blob.size,
    async read(offset, length) {
      checkRange(offset, length, blob.size);
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
    },
  };
}

export function checkRange(offset, length, size) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 ||
      offset + length > size) {
    fail(ErrorCode.TRUNCATED, `Read of ${length} bytes at ${offset} is outside a ${size}-byte file`);
  }
}

export async function readAll(source) {
  return source.read(0, source.size);
}
