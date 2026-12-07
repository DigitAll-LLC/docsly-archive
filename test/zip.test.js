import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { bytesSource } from '../src/source.js';
import { openZip } from '../src/zip.js';
import { writeZip } from '../src/zipwriter.js';
import { crc32 } from '../src/crc32.js';
import { text, zipOf } from './helpers.js';

const code = (c) => (e) => e?.code === c;
const decode = (b) => new TextDecoder().decode(b);
const run = promisify(execFile);

test('round-trips through the writer and the reader', async () => {
  const zip = await openZip(bytesSource(await zipOf({ 'a.txt': text('alpha'), 'dir/b.txt': text('beta'), 'empty': new Uint8Array(0) })));
  assert.deepEqual(zip.entries.map((e) => e.name), ['a.txt', 'dir/b.txt', 'empty']);
  assert.equal(decode(await zip.bytes('dir/b.txt')), 'beta');
  assert.equal((await zip.bytes('empty')).length, 0);
  await assert.rejects(zip.bytes('nope'), code('MISSING_ENTRY'));
});

test('strips a single wrapping directory, as the iOS app writes', async () => {
  const zip = await openZip(bytesSource(await zipOf({
    'F00D/database.json': text('{}'), 'F00D/files/doc_1': text('x'),
  })));
  assert.deepEqual(zip.entries.map((e) => e.name).sort(), ['database.json', 'files/doc_1']);
});

test('does not strip when entries do not share one directory', async () => {
  const zip = await openZip(bytesSource(await zipOf({ 'database.json': text('{}'), 'files/doc_1': text('x') })));
  assert.deepEqual(zip.entries.map((e) => e.name).sort(), ['database.json', 'files/doc_1']);
});

test('refuses unsafe entry names', async () => {
  for (const name of ['../evil', 'a/../../evil', '/abs', 'a\\b', 'a//b', './a']) {
    const bytes = await zipOf({ [name]: text('x') });
    await assert.rejects(openZip(bytesSource(bytes)), code('BAD_ZIP'), name);
  }
});

test('detects a stored entry whose bytes do not match its checksum', async () => {
  const bytes = await zipOf({ 'a.txt': text('alpha') });
  bytes[30 + 'a.txt'.length] ^= 0x20; // first data byte
  const zip = await openZip(bytesSource(bytes));
  await assert.rejects(zip.bytes('a.txt'), code('BAD_ZIP'));
});

test('reads deflated entries written by the system zip tool', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'docsly-zip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const body = 'docsly '.repeat(5000);
  await writeFile(join(dir, 'big.txt'), body);
  try {
    await run('zip', ['-q', '-9', 'out.zip', 'big.txt'], { cwd: dir });
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    t.skip('no zip tool');
    return;
  }
  const zip = await openZip(bytesSource(await readFile(join(dir, 'out.zip'))));
  assert.equal(zip.get('big.txt').method, 8);
  assert.equal(decode(await zip.bytes('big.txt')), body);
});

test('the written ZIP passes the system unzip test', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'docsly-zip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'out.zip'), await zipOf({ 'Папка/документ.pdf': text('%PDF-1.4'), 'b.txt': text('b') }));
  try {
    const { stdout } = await run('unzip', ['-t', 'out.zip'], { cwd: dir });
    assert.match(stdout, /No errors detected/);
  } catch (e) {
    if (e.code === 'ENOENT') t.skip('no unzip tool');
    else throw e;
  }
});

test('an entry of 4 GiB and an entry past 4 GiB use ZIP64 fields, and read back', async () => {
  // 4 GiB of zeros is streamed through, but only the headers are kept: the source below answers
  // reads of the data region with zeros.
  const BIG = 2 ** 32 + 5;
  const segments = [];
  let at = 0;
  const sink = {
    async write(b) {
      if (b.zero) segments.push({ start: at, length: b.length, zero: true });
      else segments.push({ start: at, length: b.length, bytes: b.slice() });
      at += b.length;
    },
  };
  const slice = 256 * 1024 * 1024;
  const zeros = () => {
    let left = BIG;
    return new ReadableStream({
      pull(c) {
        if (left === 0) return c.close();
        const n = Math.min(slice, left);
        left -= n;
        // A stand-in for n zero bytes; the sink records only its length.
        c.enqueue({ zero: true, length: n });
      },
    });
  };
  // The writer counts value.length, which the stand-in reports as n.
  await writeZip([
    { path: ['big.bin'], size: BIG, crc: 0x12345678, modified: 0, open: zeros },
    { path: ['after.txt'], size: 5, crc: crc32(text('after')), modified: 0,
      open: () => new ReadableStream({ start(c) { c.enqueue(text('after')); c.close(); } }) },
  ], sink);

  const source = {
    size: at,
    async read(offset, length) {
      const out = new Uint8Array(length);
      for (const s of segments) {
        const from = Math.max(offset, s.start);
        const to = Math.min(offset + length, s.start + s.length);
        if (from < to && !s.zero) out.set(s.bytes.subarray(from - s.start, to - s.start), from - offset);
      }
      return out;
    },
  };
  // Streaming unzippers read the local header, so its ZIP64 fields are checked directly.
  const local = new DataView((await source.read(0, 30 + 7 + 20)).buffer);
  assert.equal(local.getUint32(18, true), 0xffffffff);
  assert.equal(local.getUint32(22, true), 0xffffffff);
  assert.equal(local.getUint16(28, true), 20);
  assert.equal(local.getUint16(37, true), 0x0001);
  assert.equal(Number(local.getBigUint64(41, true)), BIG);
  assert.equal(Number(local.getBigUint64(49, true)), BIG);

  const zip = await openZip(source);
  assert.equal(zip.get('big.bin').size, BIG);
  assert.ok(zip.get('after.txt').localOffset > 2 ** 32);
  assert.equal(decode(await zip.bytes('after.txt')), 'after');
});

test('more than 65 535 entries use the ZIP64 end records, and read back', async () => {
  const entries = {};
  for (let i = 0; i < 65_600; i++) entries[`f${i}`] = new Uint8Array(0);
  const zip = await openZip(bytesSource(await zipOf(entries)));
  assert.equal(zip.entries.length, 65_600);
});
