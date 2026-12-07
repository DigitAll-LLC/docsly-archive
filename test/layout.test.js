import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from '../src/archive.js';
import { layoutFor } from '../src/index.js';
import { safeName, sniffExtension } from '../src/layout.js';
import { bytesSource } from '../src/source.js';
import { archiveOf, text } from './helpers.js';

const PDF = text('%PDF-1.7\n');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function layout(database, files) {
  const archive = await archiveOf({ database: { folders: [], documents: [], documentFolders: [], documentPages: [], ...database }, files });
  const { zip, vault } = await (await inspect(bytesSource(archive))).unlock('correct horse');
  return layoutFor(zip, vault);
}

const paths = (l) => l.files.map((f) => f.path.join('/')).sort();
const doc = (id, name, extra = {}) => ({
  id, name, mimeType: 'application/pdf', fileName: `files/d${id}`, fileSize: 1, sortOrder: 0, viewMode: 'grid',
  createdAt: 0, ...extra,
});

test('safeName keeps names usable on every system', () => {
  assert.equal(safeName('Passport: 2024/25', 'x'), 'Passport_ 2024_25');
  assert.equal(safeName('  trailing dots... ', 'x'), 'trailing dots');
  assert.equal(safeName('', 'Untitled'), 'Untitled');
  assert.equal(safeName('..', 'Untitled'), 'Untitled');
  assert.equal(safeName('CON', 'x'), '_CON');
  assert.equal(safeName('com1.txt', 'x'), '_com1.txt');
  assert.equal(safeName('a\u0000b\u001fc', 'x'), 'a_b_c');
  assert.equal([...safeName('я'.repeat(500), 'x')].length, 100); // two bytes each, 200 bytes
});

test('sniffs the formats a vault holds', () => {
  assert.equal(sniffExtension(PDF), 'pdf');
  assert.equal(sniffExtension(JPEG), 'jpg');
  assert.equal(sniffExtension(PNG), 'png');
  assert.equal(sniffExtension(text('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
  assert.equal(sniffExtension(text('\0\0\0\x18ftypheic')), 'heic');
  assert.equal(sniffExtension(text('hello')), null);
});

test('documents get an extension from their content, without doubling one they have', async () => {
  const l = await layout({
    documents: [doc(1, 'Passport'), doc(2, 'contract.pdf'), doc(3, 'Photo', { mimeType: 'application/pdf' }), doc(4, 'Notes', { mimeType: 'text/plain' })],
  }, { 'files/d1': PDF, 'files/d2': PDF, 'files/d3': JPEG, 'files/d4': text('hi') });
  assert.deepEqual(paths(l), ['Notes.txt', 'Passport.pdf', 'Photo.jpg', 'contract.pdf']);
});

test('names that collide, ignoring case, are numbered', async () => {
  const l = await layout({
    documents: [doc(1, 'Scan'), doc(2, 'scan'), doc(3, 'SCAN'), doc(4, '')],
  }, { 'files/d1': PDF, 'files/d2': PDF, 'files/d3': PDF, 'files/d4': PDF });
  assert.deepEqual(paths(l), ['SCAN (3).pdf', 'Scan.pdf', 'Untitled.pdf', 'scan (2).pdf']);
});

test('a document with several pages becomes a directory of numbered pages', async () => {
  const pages = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1, documentId: 1, pageIndex: i, fileName: `files/p${i}`, fileSize: 1,
  }));
  const files = Object.fromEntries(pages.map((p) => [p.fileName, JPEG]));
  const l = await layout({ documents: [doc(1, 'Lease', { mimeType: 'image/jpeg', fileName: 'files/p0' })], documentPages: pages }, files);
  assert.deepEqual(l.directories.map((d) => d.join('/')), ['Lease']);
  assert.equal(l.files[0].path.join('/'), 'Lease/01.jpg');
  assert.equal(l.files[9].path.join('/'), 'Lease/10.jpg');
});

test('folders nest, a document in two folders is in both, and the Inbox has its own directory', async () => {
  const l = await layout({
    folders: [
      { id: 1, name: 'Family', type: 'custom', sortOrder: 0, isLocked: false, viewMode: 'grid', createdAt: 0 },
      { id: 2, name: 'Kids', type: 'custom', sortOrder: 0, isLocked: true, viewMode: 'grid', createdAt: 0, parentId: 1 },
      { id: 3, name: 'Inbox', type: 'custom', sortOrder: 1, isLocked: false, viewMode: 'grid', createdAt: 0 },
    ],
    documents: [doc(1, 'Birth certificate'), doc(2, 'Received')],
    documentFolders: [
      { documentId: 1, folderId: 1, sortOrder: 0 },
      { documentId: 1, folderId: 2, sortOrder: 0 },
      { documentId: 2, folderId: -2, sortOrder: 0 },
    ],
  }, { 'files/d1': PDF, 'files/d2': PDF });
  assert.deepEqual(paths(l), ['Family/Birth certificate.pdf', 'Family/Kids/Birth certificate.pdf', 'Inbox/Received.pdf']);
  // The user's own folder called Inbox is the one that gives way.
  assert.deepEqual(l.directories.map((d) => d.join('/')).sort(), ['Family', 'Family/Kids', 'Inbox', 'Inbox (2)']);
});

test('the second vault and several profiles each get a directory', async () => {
  const l = await layout({
    profiles: [{ id: 0, name: 'Me' }, { id: 1, name: 'Mum' }],
    documents: [doc(1, 'A'), doc(2, 'B', { profileId: 1 }), doc(3, 'C', { isDecoy: true })],
  }, { 'files/d1': PDF, 'files/d2': PDF, 'files/d3': PDF });
  assert.deepEqual(paths(l), ['Main vault/Me/A.pdf', 'Main vault/Mum/B.pdf', 'Second vault/C.pdf']);
});

test('names that differ only in ways file systems ignore are numbered', async () => {
  const l = await layout({
    documents: [doc(1, 'KIRA'), doc(2, 'kıra'), doc(3, 'ΟΔΟΣ'), doc(4, 'οδος'), doc(5, 'οδοσ')],
  }, Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`files/d${i}`, PDF])));
  assert.deepEqual(paths(l), ['KIRA.pdf', 'kıra (2).pdf', 'ΟΔΟΣ.pdf', 'οδος (2).pdf', 'οδοσ (3).pdf']);
});

test('safeName keeps a name within 200 bytes and never hidden', () => {
  const name = safeName('文'.repeat(120), 'x');
  assert.ok(new TextEncoder().encode(name).length <= 200, String(new TextEncoder().encode(name).length));
  assert.equal(safeName('a'.repeat(199) + '.b', 'x').endsWith('.'), false);
  assert.equal(safeName('.profile', 'x'), '_profile');
  assert.equal(safeName('CONIN$', 'x'), '_CONIN$');
  assert.equal(safeName('conout$.txt', 'x'), '_conout$.txt');
});

test('a missing file is reported and left out', async () => {
  const l = await layout({ documents: [doc(1, 'Gone'), doc(2, 'Here')] }, { 'files/d2': PDF });
  assert.deepEqual(paths(l), ['Here.pdf']);
  assert.deepEqual(l.missing.map((m) => m.entry), ['files/d1']);
});
