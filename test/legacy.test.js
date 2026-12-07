import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from '../src/archive.js';
import { bytesSource } from '../src/source.js';
import { concat, hex, text, zipOf } from './helpers.js';

// SPEC.md §3: the layers of archives made before DOCSP3, built here from the published constants.

const APP_KEY = hex('7d1f6a3c9e08b5d2417af30c6e92b84d05c7e9a1f3b6d80429ac15e7d3f9b602');
const code = (c) => (e) => e?.code === c;
const payload = () => zipOf({ 'database.json': text('{"folders":[],"documents":[]}') });

async function gcm(keyBytes, plain) {
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return concat(iv, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain)));
}

async function docsp2(plain, passphrase, iterations = 1000) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const material = await crypto.subtle.importKey('raw', text(passphrase), 'PBKDF2', false, ['deriveBits']);
  const key = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, 256));
  const it = new Uint8Array(4);
  new DataView(it.buffer).setUint32(0, iterations);
  return concat(text('DOCSP2'), it, salt, await gcm(key, plain));
}

const docsk1 = async (inner) => concat(text('DOCSK1'), await gcm(APP_KEY, inner));

test('DOCSK1 around a plain ZIP opens without a passphrase and says it is unprotected', async () => {
  const a = await inspect(bytesSource(await docsk1(await payload())));
  assert.equal(a.format, 'ZIP');
  assert.equal(a.needsPassphrase, false);
  assert.equal(a.unprotected, true);
  assert.equal((await a.unlock()).vault.documentCount, 0);
});

test('DOCSK1 around DOCSP2 needs the passphrase', async () => {
  const a = await inspect(bytesSource(await docsk1(await docsp2(await payload(), 'old pass'))));
  assert.equal(a.format, 'DOCSP2');
  assert.equal(a.needsPassphrase, true);
  await assert.rejects(a.unlock('wrong'), code('AUTH_FAILED'));
  assert.equal((await a.unlock('old pass')).vault.documentCount, 0);
});

test('a bare DOCSP2 archive opens with its passphrase', async () => {
  const a = await inspect(bytesSource(await docsp2(await payload(), 'old pass')));
  assert.equal(a.format, 'DOCSP2');
  assert.equal((await a.unlock('old pass')).vault.documentCount, 0);
});

test('a bare ZIP opens and says it is unprotected', async () => {
  const a = await inspect(bytesSource(await payload()));
  assert.equal(a.format, 'ZIP');
  assert.equal(a.unprotected, true);
  assert.equal(a.open, false);
});

test('DOCSK1 around anything else is not supported', async () => {
  await assert.rejects(inspect(bytesSource(await docsk1(text('random bytes of a pre-release PIN layer')))), code('UNSUPPORTED'));
});

test('a damaged DOCSK1 layer is reported as damage, not as a wrong passphrase', async () => {
  const bytes = await docsk1(await payload());
  bytes[30] ^= 1;
  await assert.rejects(inspect(bytesSource(bytes)), code('BAD_HEADER'));
});

test('a file that starts like DOCSP3 but is shorter than its header is truncated', async () => {
  await assert.rejects(inspect(bytesSource(text('DOCSP3\0\0\0'))), code('TRUNCATED'));
});

test('a single-block archive too large to hold in memory is refused before it is read', async () => {
  for (const magic of ['DOCSK1', 'DOCSP2']) {
    const head = new Uint8Array(64);
    head.set(new TextEncoder().encode(magic));
    const huge = {
      size: 3 * 1024 * 1024 * 1024,
      read: async (offset, length) => {
        if (length > head.length) throw new Error('read the whole file');
        return head.slice(offset, offset + length);
      },
    };
    await assert.rejects(inspect(huge), (e) => e?.code === 'UNSUPPORTED', magic);
  }
});
