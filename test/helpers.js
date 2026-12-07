import { writeZip } from '../src/zipwriter.js';
import { crc32 } from '../src/crc32.js';

// A DOCSP3 writer written from SPEC.md §2 for the tests. It is checked against the apps' vectors in
// docsp3.test.js, which is what makes the archives it builds a fair stand-in for the apps' own.

const be32 = (v) => new Uint8Array([v >>> 24, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);

export function concat(...parts) {
  return concatAll(parts);
}

export function concatAll(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export const hex = (s) => Uint8Array.from(s.match(/../g), (h) => parseInt(h, 16));
export const toHex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
export const text = (s) => new TextEncoder().encode(s);

export async function encryptDocsp3(plain, passphrase, {
  iterations = 1000,
  chunkSize = 1024,
  salt = crypto.getRandomValues(new Uint8Array(16)),
  baseNonce = crypto.getRandomValues(new Uint8Array(8)),
} = {}) {
  const material = await crypto.subtle.importKey('raw', text(passphrase), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const parts = [text('DOCSP3'), be32(iterations), salt, be32(chunkSize), baseNonce];
  const count = Math.max(1, Math.ceil(plain.length / chunkSize));
  for (let i = 0; i < count; i++) {
    const final = i === count - 1;
    const sealed = await crypto.subtle.encrypt({
      name: 'AES-GCM',
      iv: concat(baseNonce, be32(i)),
      additionalData: concat(be32(i), new Uint8Array([final ? 1 : 0])),
    }, key, plain.subarray(i * chunkSize, (i + 1) * chunkSize));
    parts.push(new Uint8Array(sealed));
  }
  return concat(...parts);
}

/** A stored ZIP of name → bytes, built with the library's own writer. */
export async function zipOf(entries) {
  const chunks = [];
  const items = Object.entries(entries).map(([name, bytes]) => ({
    path: name.split('/'),
    size: bytes.length,
    crc: crc32(bytes),
    modified: 0,
    open: () => new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }),
  }));
  await writeZip(items, { write: async (b) => { chunks.push(b.slice()); } });
  return concatAll(chunks);
}

/** A whole archive from a database object and its files. */
export async function archiveOf({ database, metadata = { version: 1 }, files = {}, passphrase = 'correct horse', ...options }) {
  const payload = await zipOf({
    'metadata.json': text(JSON.stringify(metadata)),
    'database.json': text(JSON.stringify(database)),
    ...files,
  });
  return encryptDocsp3(payload, passphrase, options);
}
