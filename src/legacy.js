import { ErrorCode, fail } from './errors.js';
import { checkIterations, deriveKey, readUint32, startsWith, subtle } from './docsp3.js';

// SPEC.md §3. Both layers are single GCM messages, so they are read whole: the tag is at the end
// and nothing inside can be trusted before it.

export const DOCSP2_MAGIC = new Uint8Array([0x44, 0x4f, 0x43, 0x53, 0x50, 0x32]); // "DOCSP2"
export const DOCSK1_MAGIC = new Uint8Array([0x44, 0x4f, 0x43, 0x53, 0x4b, 0x31]); // "DOCSK1"

// The constant both apps compiled in (SPEC.md §3.2). It protects nothing, and is here only so that
// archives from those builds can be opened.
const APP_KEY = hex('7d1f6a3c9e08b5d2417af30c6e92b84d05c7e9a1f3b6d80429ac15e7d3f9b602');

const DOCSP2_HEADER = 6 + 4 + 16 + 12;

function hex(s) {
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function gcmOpen(key, iv, sealed) {
  try {
    return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, sealed));
  } catch (e) {
    return null;
  }
}

export async function unwrapAppKey(bytes) {
  if (!startsWith(bytes, DOCSK1_MAGIC) || bytes.length < 6 + 12 + 16) {
    fail(ErrorCode.TRUNCATED, 'The DOCSK1 layer is incomplete');
  }
  const key = await subtle().importKey('raw', APP_KEY, 'AES-GCM', false, ['decrypt']);
  const plain = await gcmOpen(key, bytes.subarray(6, 18), bytes.subarray(18));
  // The key is a constant, so this cannot fail over a passphrase: only damaged bytes get here.
  if (!plain) fail(ErrorCode.BAD_HEADER, 'The archive is damaged (DOCSK1 layer)');
  return plain;
}

export function docsp2Iterations(bytes) {
  if (!startsWith(bytes, DOCSP2_MAGIC) || bytes.length < DOCSP2_HEADER + 16) {
    fail(ErrorCode.TRUNCATED, 'The DOCSP2 layer is incomplete');
  }
  const iterations = readUint32(bytes, 6);
  checkIterations(iterations);
  return iterations;
}

export async function openDocsp2(bytes, passphrase) {
  const iterations = docsp2Iterations(bytes);
  const key = await deriveKey(passphrase, bytes.subarray(10, 26), iterations);
  const plain = await gcmOpen(key, bytes.subarray(26, 38), bytes.subarray(DOCSP2_HEADER));
  if (!plain) fail(ErrorCode.AUTH_FAILED, 'Wrong passphrase, or the archive is damaged');
  return plain;
}
