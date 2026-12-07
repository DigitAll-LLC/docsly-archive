import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { inspect } from '../src/archive.js';
import { bytesSource } from '../src/source.js';
import { archiveOf, text } from './helpers.js';

const CLI = fileURLToPath(new URL('../cli/docsly.js', import.meta.url));
const ANDROID = fileURLToPath(new URL('fixtures/android-v3.docsly', import.meta.url));

function cli(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'docsly-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('lists an archive', async () => {
  const r = await cli([ANDROID, '--passphrase-stdin'], 'fixture-pass\n');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^CrossPlatform {2}\(18 bytes\)$/m);
});

test('extracts into a directory', async (t) => {
  const out = join(await tempDir(t), 'out');
  const r = await cli([ANDROID, '--passphrase-stdin', '-o', out], 'fixture-pass\n');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(await readdir(out), ['CrossPlatform']);
  assert.equal(await readFile(join(out, 'CrossPlatform'), 'utf8'), 'hello from android');
});

test('refuses to extract into a directory that is not empty', async (t) => {
  const out = await tempDir(t);
  await writeFile(join(out, 'keep.txt'), 'mine');
  const r = await cli([ANDROID, '--passphrase-stdin', '-o', out], 'fixture-pass\n');
  assert.equal(r.status, 2);
  assert.equal(await readFile(join(out, 'keep.txt'), 'utf8'), 'mine');
});

test('writes the documents as a ZIP, and the payload unchanged', async (t) => {
  const dir = await tempDir(t);
  const zipped = await cli([ANDROID, '--passphrase-stdin', '--zip', join(dir, 'docs.zip')], 'fixture-pass\n');
  assert.equal(zipped.status, 0, zipped.stderr);
  const raw = await cli([ANDROID, '--passphrase-stdin', '--raw', join(dir, 'payload.zip')], 'fixture-pass\n');
  assert.equal(raw.status, 0, raw.stderr);
  const payload = await readFile(join(dir, 'payload.zip'));
  assert.equal(payload.subarray(0, 4).toString('latin1'), 'PK\x03\x04');
  assert.ok((await readdir(dir)).every((n) => !n.endsWith('.part')));
});

test('a wrong passphrase fails with a plain message and writes nothing', async (t) => {
  const dir = await tempDir(t);
  const r = await cli([ANDROID, '--passphrase-stdin', '--zip', join(dir, 'docs.zip')], 'not it\n');
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'Wrong passphrase, or the file is damaged.');
  assert.deepEqual(await readdir(dir), []);
});

test('a damaged file stops the extraction and leaves no partial file behind', async (t) => {
  const dir = await tempDir(t);
  const payloadFiles = { 'files/a': text('a'.repeat(50_000)), 'files/b': text('b'.repeat(50_000)) };
  const archive = await archiveOf({
    database: {
      folders: [],
      documents: ['a', 'b'].map((n, i) => ({ id: i, name: n, mimeType: 'text/plain', fileName: `files/${n}`, fileSize: 50_000, sortOrder: i, viewMode: 'grid', createdAt: 0 })),
    },
    files: payloadFiles,
    chunkSize: 1024,
  });
  // Damage the middle of file a, past what is read to name it: the archive opens and lists, and the
  // failure comes while a is being written.
  archive[38 + 30 * 1040 + 100] ^= 1;
  const file = join(dir, 'damaged.docsly');
  await writeFile(file, archive);
  assert.equal((await inspect(bytesSource(archive))).needsPassphrase, true);
  const out = join(dir, 'out');
  const r = await cli([file, '--passphrase-stdin', '-o', out], 'correct horse\n');
  assert.equal(r.status, 1);
  assert.equal(r.stderr.trim(), 'The archive is damaged: part of it fails its integrity check.');
  assert.deepEqual(await readdir(out), []);
});

test('a document named like a temporary file does not collide with another', async (t) => {
  const dir = await tempDir(t);
  // Written first, under the name the second document's temporary file would take.
  const archive = await archiveOf({
    database: {
      folders: [],
      documents: [
        { id: 1, name: 'x.pdf.part', mimeType: 'application/octet-stream', fileName: 'files/1', fileSize: 2, sortOrder: 0, viewMode: 'grid', createdAt: 0 },
        { id: 2, name: 'x', mimeType: 'application/pdf', fileName: 'files/2', fileSize: 9, sortOrder: 1, viewMode: 'grid', createdAt: 0 },
      ],
    },
    files: { 'files/1': text('zz'), 'files/2': text('%PDF-1.4\n') },
  });
  const file = join(dir, 'a.docsly');
  await writeFile(file, archive);
  const out = join(dir, 'out');
  const r = await cli([file, '--passphrase-stdin', '-o', out], 'correct horse\n');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual((await readdir(out)).sort(), ['x.pdf', 'x.pdf.part']);
});

test('names from the archive reach the terminal without control characters', async (t) => {
  const dir = await tempDir(t);
  const archive = await archiveOf({
    database: { folders: [], documents: [{ id: 1, name: 'evil\u001b]0;pwned\u0007\u009b', mimeType: 'application/pdf', fileName: 'files/missing', fileSize: 1, sortOrder: 0, viewMode: 'grid', createdAt: 0 }] },
  });
  const file = join(dir, 'a.docsly');
  await writeFile(file, archive);
  const r = await cli([file, '--passphrase-stdin'], 'correct horse\n');
  assert.equal(r.status, 3);
  assert.doesNotMatch(r.stderr + r.stdout, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.match(r.stderr, /evil\?]0;pwned\?\?/);
});

test('usage errors exit with 2', async () => {
  assert.equal((await cli([])).status, 2);
  assert.equal((await cli([ANDROID, '--bogus'])).status, 2);
  assert.equal((await cli([ANDROID, '-o', 'a', '--zip', 'b'])).status, 2);
  assert.equal((await cli(['--help'])).status, 0);
});

test('extracting into a path that is a file is a usage error, not a stack trace', async (t) => {
  const dir = await tempDir(t);
  const file = join(dir, 'afile');
  await writeFile(file, 'x');
  const r = await cli([ANDROID, '--passphrase-stdin', '-o', file], 'fixture-pass\n');
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /is not a directory/);
  assert.doesNotMatch(r.stderr, /at ensureEmptyDirectory/);
});

test('a folder path longer than the file system allows stops with a plain message', async (t) => {
  const dir = await tempDir(t);
  const long = 'f'.repeat(200);
  const folders = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1, name: `${long}${i}`, type: 'custom', sortOrder: 0, isLocked: false, viewMode: 'grid', createdAt: 0,
    parentId: i === 0 ? null : i,
  }));
  const archive = await archiveOf({
    database: {
      folders,
      documents: [{ id: 1, name: 'x', mimeType: 'application/pdf', fileName: 'files/1', fileSize: 9, sortOrder: 0, viewMode: 'grid', createdAt: 0 }],
      documentFolders: [{ documentId: 1, folderId: 30, sortOrder: 0 }],
    },
    files: { 'files/1': text('%PDF-1.4\n') },
  });
  const file = join(dir, 'a.docsly');
  await writeFile(file, archive);
  const r = await cli([file, '--passphrase-stdin', '-o', join(dir, 'out')], 'correct horse\n');
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /too long/);
  assert.doesNotMatch(r.stderr, /^\s+at /m);
});
