import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from '../src/archive.js';
import { bytesSource } from '../src/source.js';
import { resolveParents } from '../src/vault.js';
import { archiveOf, text } from './helpers.js';

const code = (c) => (e) => e?.code === c;

async function open(database, files = {}, metadata) {
  const archive = await archiveOf({ database, files, metadata });
  return (await (await inspect(bytesSource(archive))).unlock('correct horse')).vault;
}

const folder = (id, extra = {}) => ({
  id, name: `F${id}`, type: 'custom', sortOrder: 0, isLocked: false, viewMode: 'grid', createdAt: 0, ...extra,
});
const doc = (id, extra = {}) => ({
  id, name: `D${id}`, mimeType: 'application/pdf', fileName: `files/d${id}`, thumbnailFileName: null,
  fileSize: 1, sortOrder: 0, viewMode: 'grid', createdAt: 0, ...extra,
});
const filesFor = (...ids) => Object.fromEntries(ids.map((id) => [`files/d${id}`, text(`d${id}`)]));
const db = (extra) => ({ folders: [], documents: [], familyMembers: [], documentFolders: [], documentPages: [], ...extra });

const parentsOf = (rows) => Object.fromEntries(resolveParents(rows.map((r) => ({
  isDecoy: false, storedProfileId: 0, parentId: null, ...r,
}))));

test('parents: a valid chain is kept', () => {
  assert.deepEqual(parentsOf([{ id: 1 }, { id: 2, parentId: 1 }, { id: 3, parentId: 2 }]), { 1: null, 2: 1, 3: 2 });
});

test('parents: a missing parent puts the folder at the top', () => {
  assert.deepEqual(parentsOf([{ id: 2, parentId: 9 }]), { 2: null });
});

test('parents: a parent in the other vault or another profile does not count', () => {
  assert.deepEqual(parentsOf([
    { id: 1 }, { id: 2, parentId: 1, isDecoy: true }, { id: 3, parentId: 1, storedProfileId: 4 },
  ]), { 1: null, 2: null, 3: null });
});

test('parents: a repeated id loses its parent', () => {
  assert.deepEqual(parentsOf([{ id: 1 }, { id: 2, parentId: 1 }, { id: 2, parentId: 1 }]), { 1: null, 2: null });
});

test('parents: every member of a cycle goes to the top, and what hangs from it stays', () => {
  const rows = [{ id: 1, parentId: 3 }, { id: 2, parentId: 1 }, { id: 3, parentId: 2 }, { id: 4, parentId: 2 }];
  const expected = { 1: null, 2: null, 3: null, 4: 2 };
  assert.deepEqual(parentsOf(rows), expected);
  assert.deepEqual(parentsOf([...rows].reverse()), expected);
  assert.deepEqual(parentsOf([{ id: 5, parentId: 5 }]), { 5: null });
});

test('Android rows (defaults left out) and iOS rows (nulls written) read the same', async () => {
  const android = await open(db({
    folders: [folder(1)],
    documents: [doc(10)],
    documentFolders: [{ documentId: 10, folderId: 1, sortOrder: 0 }],
  }), filesFor(10));
  const ios = await open(db({
    folders: [folder(1, { assignment: 'personal', isDecoy: false, isHidden: false, customIcon: null, profileId: 0, parentId: null })],
    documents: [doc(10, { memberIds: [], isFavorite: false, isDecoy: false, profileId: 0 })],
    documentFolders: [{ documentId: 10, folderId: 1, sortOrder: 0 }],
    profiles: [],
  }), filesFor(10));
  assert.deepEqual(ios, android);
});

test('a document is in each of its folders, the Inbox is per vault, and the rest is at the top', async () => {
  const vault = await open(db({
    folders: [folder(1), folder(2), folder(3, { parentId: 1 })],
    documents: [doc(10), doc(11), doc(12), doc(13), doc(14)],
    documentFolders: [
      { documentId: 10, folderId: 1, sortOrder: 0 },
      { documentId: 10, folderId: 3, sortOrder: 0 },
      { documentId: 11, folderId: -2, sortOrder: 0 },
      { documentId: 12, folderId: -1, sortOrder: 0 },
      { documentId: 14, folderId: 99, sortOrder: 0 },
    ],
  }), filesFor(10, 11, 12, 13, 14));
  const [main] = vault.vaults;
  const [p] = main.profiles;
  assert.deepEqual(p.folders.map((f) => f.id), [1, 2]);
  assert.deepEqual(p.folders[0].children.map((f) => f.id), [3]);
  assert.deepEqual(p.folders[0].documents.map((d) => d.id), [10]);
  assert.deepEqual(p.folders[0].children[0].documents.map((d) => d.id), [10]);
  assert.deepEqual(main.inbox.map((d) => d.id), [11]);
  // 12 is linked to "no folder", 13 to nothing, 14 to a folder the archive does not have.
  assert.deepEqual(p.documents.map((d) => d.id), [12, 13, 14]);
});

test('the second vault stays apart and is one profile', async () => {
  const vault = await open(db({
    folders: [folder(1), folder(2, { isDecoy: true, profileId: 7 })],
    documents: [doc(10), doc(11, { isDecoy: true, profileId: 7 })],
    documentFolders: [
      { documentId: 10, folderId: 2, sortOrder: 0 }, // a link across vaults does not count
      { documentId: 11, folderId: 2, sortOrder: 0 },
    ],
  }), filesFor(10, 11));
  assert.deepEqual(vault.vaults.map((v) => v.isDecoy), [false, true]);
  const second = vault.vaults[1];
  assert.deepEqual(second.profiles.map((p) => p.profile.id), [0]);
  assert.deepEqual(second.profiles[0].folders[0].documents.map((d) => d.id), [11]);
  assert.deepEqual(vault.vaults[0].profiles[0].documents.map((d) => d.id), [10]);
});

test('profiles are kept apart and ordered as the user ordered them', async () => {
  const vault = await open(db({
    profiles: [{ id: 0, name: 'Me', sortOrder: 1 }, { id: 3, name: 'Mum', sortOrder: 0 }],
    documents: [doc(10), doc(11, { profileId: 3 })],
  }), filesFor(10, 11));
  assert.deepEqual(vault.vaults[0].profiles.map((p) => p.profile.name), ['Mum', 'Me']);
});

test('a document with pages consists of its pages, in page order', async () => {
  const vault = await open(db({
    documents: [doc(10, { mimeType: 'image/jpeg', fileName: 'files/p0' })],
    documentPages: [
      { id: 3, documentId: 10, pageIndex: 2, fileName: 'files/p2', thumbnailFileName: null, fileSize: 1 },
      { id: 1, documentId: 10, pageIndex: 0, fileName: 'files/p0', thumbnailFileName: null, fileSize: 1 },
      { id: 2, documentId: 10, pageIndex: 1, fileName: 'files/p1', thumbnailFileName: null, fileSize: 1 },
    ],
  }), { 'files/p0': text('0'), 'files/p1': text('1'), 'files/p2': text('2') });
  assert.deepEqual(vault.vaults[0].profiles[0].documents[0].files.map((f) => f.entry), ['files/p0', 'files/p1', 'files/p2']);
});

test('tags come from memberIds and from the older familyMemberId', async () => {
  const vault = await open(db({
    familyMembers: [{ id: 1, name: 'Anna', color: '#f00', sortOrder: 0, createdAt: 0 },
      { id: 2, name: 'Ben', color: '#0f0', sortOrder: 0, createdAt: 0 }],
    documents: [doc(10, { memberIds: [1], familyMemberId: 2 }), doc(11, { familyMemberId: 1, memberIds: [1] })],
  }), filesFor(10, 11));
  const [a, b] = vault.vaults[0].profiles[0].documents;
  assert.deepEqual(a.tags.map((t) => t.name), ['Anna', 'Ben']);
  assert.deepEqual(b.tags.map((t) => t.name), ['Anna']);
});

test('a reference to a missing file is reported, not fatal', async () => {
  const vault = await open(db({ documents: [doc(10)] }));
  assert.equal(vault.vaults[0].profiles[0].documents[0].files[0].missing, true);
});

test('malformed database rows are refused with a reason', async () => {
  await assert.rejects(open(db({ documents: [{ ...doc(10), id: '10' }] })), code('BAD_DATABASE'));
  await assert.rejects(open(db({ documents: [{ ...doc(10), fileName: undefined }] })), code('BAD_DATABASE'));
  await assert.rejects(open(db({ documents: [doc(10), doc(10)] }), filesFor(10)), code('BAD_DATABASE'));
  await assert.rejects(open({ documents: [] }), code('BAD_DATABASE'));
  await assert.rejects(open(db({ folders: {} })), code('BAD_DATABASE'));
});

test('metadata: partial and withProfiles default when absent', async () => {
  const vault = await open(db({}), {}, { version: 1, createdAt: 5 });
  assert.equal(vault.metadata.partial, false);
  assert.equal(vault.metadata.withProfiles, true);
  assert.equal(vault.metadata.createdAt, 5);
});

test('a detached document file becomes page 0, ahead of the pages', async () => {
  const vault = await open(db({
    documents: [doc(10, { mimeType: 'image/jpeg', fileName: 'files/d10' })],
    documentPages: [
      { id: 2, documentId: 10, pageIndex: 0, fileName: 'files/p1', fileSize: 1 },
      { id: 3, documentId: 10, pageIndex: 1, fileName: 'files/p2', fileSize: 1 },
    ],
  }), { 'files/d10': text('0'), 'files/p1': text('1'), 'files/p2': text('2') });
  assert.deepEqual(vault.vaults[0].profiles[0].documents[0].files.map((f) => f.entry), ['files/d10', 'files/p1', 'files/p2']);
});

test('an archive from before August 2026, where page 0 is a copy of the document file, has no duplicate page', async () => {
  // Then the writer stored page 0 as an entry of its own with the document file's bytes.
  const vault = await open(db({
    documents: [doc(10, { mimeType: 'image/jpeg', fileName: 'files/doc_10_a' })],
    documentPages: [
      { id: 2, documentId: 10, pageIndex: 0, fileName: 'files/page_2_b', fileSize: 5 },
      { id: 3, documentId: 10, pageIndex: 1, fileName: 'files/page_3_c', fileSize: 5 },
    ],
  }), { 'files/doc_10_a': text('first'), 'files/page_2_b': text('first'), 'files/page_3_c': text('other') });
  assert.deepEqual(vault.vaults[0].profiles[0].documents[0].files.map((f) => f.entry), ['files/page_2_b', 'files/page_3_c']);
});

test('a detached document file that is not in the archive adds nothing', async () => {
  const vault = await open(db({
    documents: [doc(10, { fileName: 'files/gone' })],
    documentPages: [{ id: 2, documentId: 10, pageIndex: 0, fileName: 'files/p1', fileSize: 1 }],
  }), { 'files/p1': text('1') });
  assert.deepEqual(vault.vaults[0].profiles[0].documents[0].files.map((f) => f.entry), ['files/p1']);
});

test('profiles come from the rows as well as the catalogue', async () => {
  const vault = await open(db({ documents: [doc(10), doc(11, { profileId: 5 })] }), filesFor(10, 11));
  assert.deepEqual(vault.vaults[0].profiles.map((p) => p.profile.id), [0, 5]);
});

test('rows of a document that was left out are ignored', async () => {
  const vault = await open(db({
    folders: [folder(1)],
    documents: [doc(10)],
    documentFolders: [{ documentId: 10, folderId: 1, sortOrder: 0 }, { documentId: 99, folderId: 1, sortOrder: 1 }],
    documentPages: [{ id: 5, documentId: 99, pageIndex: 1, fileName: 'files/p', fileSize: 1 }],
  }), { ...filesFor(10), 'files/p': text('p') });
  assert.deepEqual(vault.vaults[0].profiles[0].folders[0].documents.map((d) => d.id), [10]);
  assert.equal(vault.documentCount, 1);
});

test('an archive of the second vault alone has no empty main vault', async () => {
  const vault = await open(db({ documents: [doc(10, { isDecoy: true })] }), filesFor(10));
  assert.deepEqual(vault.vaults.map((v) => v.isDecoy), [true]);
});

const chain = (depth) => Array.from({ length: depth }, (_, i) => folder(i + 1, { parentId: i === 0 ? null : i }));

test('folders nested 256 deep open', async () => {
  const vault = await open(db({ folders: chain(256) }));
  let depth = 0;
  for (let list = vault.vaults[0].profiles[0].folders; list.length > 0; list = list[0].children) depth++;
  assert.equal(depth, 256);
});

test('folders nested deeper than 256 are refused as a bad database, not a crash', async () => {
  await assert.rejects(open(db({ folders: chain(257) })), code('BAD_DATABASE'));
  await assert.rejects(open(db({ folders: chain(20000) })), code('BAD_DATABASE'));
});

test('parents: a long chain ending in a cycle clears only the cycle', () => {
  const rows = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, parentId: i === 0 ? null : i }));
  rows.push({ id: 5001, parentId: 5002 }, { id: 5002, parentId: 5001 }, { id: 5003, parentId: 5001 });
  const p = parentsOf(rows);
  assert.equal(p[5000], 4999);
  assert.equal(p[5001], null);
  assert.equal(p[5002], null);
  assert.equal(p[5003], 5001);
});
