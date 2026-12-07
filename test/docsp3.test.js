import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openDocsp3 } from '../src/docsp3.js';
import { inspect } from '../src/archive.js';
import { bytesSource } from '../src/source.js';
import { concat, encryptDocsp3, hex, text, toHex, zipOf } from './helpers.js';

// SPEC.md §7: the bytes both apps' test suites pin their writers to.
const VECTOR = hex('444f43535033000003e8000102030405060708090a0b0c0d0e0f00000004a0a1a2a3a4a5a6a7' +
  '46c8a3967cbff312ec204cd1b82c2b0961a2d27da0b02e418d94e5f8e4b2ad36af9d2fffffcf');
const NON_ASCII_VECTOR = hex('444f43535033000003e8000102030405060708090a0b0c0d0e0f00000004a0a1a2a3a4a5a6a7' +
  '85802055c8abb0ccc868f38cf3a519f820a87bca83b0674bfb837e64a6caf1543742c5d73ae4');
const VECTOR_OPTIONS = {
  iterations: 1000,
  chunkSize: 4,
  salt: Uint8Array.from({ length: 16 }, (_, i) => i),
  baseNonce: Uint8Array.from({ length: 8 }, (_, i) => 0xa0 + i),
};

const PASS = 'correct horse';
const decode = (b) => new TextDecoder().decode(b);
const code = (c) => (e) => e?.code === c;

async function plain(archive, passphrase = PASS) {
  const p = await openDocsp3(bytesSource(archive), passphrase);
  return p.read(0, p.size);
}

function pattern(n) {
  return Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 0xff);
}

test('decrypts the cross-platform vector', async () => {
  assert.equal(decode(await plain(VECTOR, 'vector-pass')), 'Docsly');
});

test('decrypts the vector with a non-ASCII passphrase, encoded as UTF-8', async () => {
  assert.equal(decode(await plain(NON_ASCII_VECTOR, 'пароль-🔐')), 'Docsly');
});

test('the test writer reproduces both vectors byte for byte', async () => {
  assert.equal(toHex(await encryptDocsp3(text('Docsly'), 'vector-pass', VECTOR_OPTIONS)), toHex(VECTOR));
  assert.equal(toHex(await encryptDocsp3(text('Docsly'), 'пароль-🔐', VECTOR_OPTIONS)), toHex(NON_ASCII_VECTOR));
});

test('reads any range across chunk boundaries', async () => {
  const data = pattern(10_000);
  const p = await openDocsp3(bytesSource(await encryptDocsp3(data, PASS, { chunkSize: 1000 })), PASS);
  assert.equal(p.size, data.length);
  assert.equal(p.chunkCount, 10);
  for (const [offset, length] of [[0, 1], [999, 2], [0, 10_000], [4321, 3333], [9999, 1], [5000, 0]]) {
    assert.deepEqual(await p.read(offset, length), data.subarray(offset, offset + length), `${offset}+${length}`);
  }
  await assert.rejects(p.read(9999, 2), code('TRUNCATED'));
});

test('a plaintext that fills its last chunk exactly has no empty trailer', async () => {
  const data = pattern(3000);
  const archive = await encryptDocsp3(data, PASS, { chunkSize: 1000 });
  assert.equal(archive.length, 38 + 3 * 1016);
  assert.deepEqual(await plain(archive), data);
});

test('an empty plaintext is one final chunk holding only a tag', async () => {
  const archive = await encryptDocsp3(new Uint8Array(0), PASS, { chunkSize: 1000 });
  assert.equal(archive.length, 38 + 16);
  assert.equal((await plain(archive)).length, 0);
});

test('a wrong passphrase is refused before anything is returned', async () => {
  const archive = await encryptDocsp3(pattern(5000), PASS, { chunkSize: 1000 });
  await assert.rejects(openDocsp3(bytesSource(archive), 'Correct horse'), code('AUTH_FAILED'));
});

test('a changed byte fails the chunk it is in, and only when that chunk is read', async () => {
  const archive = await encryptDocsp3(pattern(5000), PASS, { chunkSize: 1000 });
  archive[38 + 2 * 1016 + 500] ^= 0x01;
  const p = await openDocsp3(bytesSource(archive), PASS);
  assert.deepEqual(await p.read(0, 1000), pattern(5000).subarray(0, 1000));
  await assert.rejects(p.read(2000, 10), code('AUTH_FAILED'));
  await assert.rejects(p.verify(), code('AUTH_FAILED'));
});

test('a changed header byte fails, whichever field it is in', async () => {
  const original = await encryptDocsp3(pattern(2500), PASS, { chunkSize: 1000 });
  for (const offset of [9, 12, 33]) { // iterations, salt, baseNonce
    const archive = original.slice();
    archive[offset] ^= 0x01;
    await assert.rejects(openDocsp3(bytesSource(archive), PASS), code('AUTH_FAILED'), `offset ${offset}`);
  }
});

test('an archive cut at a chunk boundary is refused, not read as a shorter one', async () => {
  const archive = await encryptDocsp3(pattern(5000), PASS, { chunkSize: 1000 });
  await assert.rejects(openDocsp3(bytesSource(archive.subarray(0, 38 + 3 * 1016)), PASS), code('AUTH_FAILED'));
});

test('an archive cut inside a chunk is refused', async () => {
  const archive = await encryptDocsp3(pattern(5000), PASS, { chunkSize: 1000 });
  await assert.rejects(openDocsp3(bytesSource(archive.subarray(0, 38 + 3 * 1016 + 10)), PASS), code('TRUNCATED'));
  await assert.rejects(openDocsp3(bytesSource(archive.subarray(0, 38 + 3 * 1016 + 500)), PASS), code('AUTH_FAILED'));
  await assert.rejects(openDocsp3(bytesSource(archive.subarray(0, 38 + 10)), PASS), code('TRUNCATED'));
  await assert.rejects(openDocsp3(bytesSource(archive.subarray(0, 38)), PASS), code('TRUNCATED'));
});

test('swapped chunks are refused', async () => {
  const archive = await encryptDocsp3(pattern(4000), PASS, { chunkSize: 1000 });
  const a = archive.slice(38, 38 + 1016);
  const b = archive.slice(38 + 1016, 38 + 2032);
  const swapped = concat(archive.subarray(0, 38), b, a, archive.subarray(38 + 2032));
  const p = await openDocsp3(bytesSource(swapped), PASS);
  await assert.rejects(p.read(0, 1), code('AUTH_FAILED'));
});

test('bytes appended after the last chunk are refused', async () => {
  const archive = await encryptDocsp3(pattern(4000), PASS, { chunkSize: 1000 });
  await assert.rejects(openDocsp3(bytesSource(concat(archive, new Uint8Array(20))), PASS), code('AUTH_FAILED'));
});

test('header bounds are enforced before a key is derived', async () => {
  const base = await encryptDocsp3(pattern(10), PASS, { chunkSize: 1000 });
  const withField = (offset, value) => {
    const a = base.slice();
    new DataView(a.buffer).setUint32(offset, value);
    return a;
  };
  for (const iterations of [0, 10_000_001, 0xffffffff]) {
    await assert.rejects(openDocsp3(bytesSource(withField(6, iterations)), PASS), code('BAD_HEADER'));
  }
  for (const chunkSize of [0, 64 * 1024 * 1024 + 1]) {
    await assert.rejects(openDocsp3(bytesSource(withField(26, chunkSize)), PASS), code('BAD_HEADER'));
  }
});

test('anything else is not an archive', async () => {
  await assert.rejects(inspect(bytesSource(text('hello, this is not an archive at all, not even close'))),
    code('NOT_AN_ARCHIVE'));
  await assert.rejects(inspect(bytesSource(new Uint8Array(0))), code('NOT_AN_ARCHIVE'));
});

test('an archive shared without a password opens without asking for one', async () => {
  const payload = await zipOf({ 'database.json': text('{"folders":[],"documents":[]}') });
  const archive = await encryptDocsp3(payload, 'docsly-open-archive-v1', { iterations: 1 });
  const a = await inspect(bytesSource(archive));
  assert.equal(a.needsPassphrase, false);
  assert.equal(a.open, true);
  const { vault } = await a.unlock();
  assert.equal(vault.documentCount, 0);
});

test('a protected archive asks for its passphrase and refuses an empty one', async () => {
  const payload = await zipOf({ 'database.json': text('{"folders":[],"documents":[]}') });
  const a = await inspect(bytesSource(await encryptDocsp3(payload, PASS)));
  assert.equal(a.needsPassphrase, true);
  assert.equal(a.open, false);
  await assert.rejects(a.unlock(''), code('PASSPHRASE_REQUIRED'));
  await assert.rejects(a.unlock(undefined), code('PASSPHRASE_REQUIRED'));
});
