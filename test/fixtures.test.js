import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { inspect } from '../src/archive.js';
import { layoutFor } from '../src/index.js';
import { bytesSource } from '../src/source.js';

// Archives written by the apps themselves, not by anything in this repository.
//
// android-v3.docsly  Docsly for Android's own writer (the app's backup round-trip test), DOCSP3.
// ios-v3.docsly      Docsly for iOS's own writer, a folder export (the app's folder-export test), DOCSP3:
//                    entries under a <uuid>/ directory, nulls written out, JSON with \/ escapes.
// v2-appkey.docsly   The layered format of mid-2026 builds: DOCSK1 around DOCSP2, written by the
//                    generator the iOS test suite keeps for its migration test.

const fixture = async (name) => bytesSource(await readFile(new URL(`fixtures/${name}`, import.meta.url)));
const code = (c) => (e) => e?.code === c;
const decode = (b) => new TextDecoder().decode(b);

test('opens an archive written by the Android app', async () => {
  const archive = await inspect(await fixture('android-v3.docsly'));
  assert.equal(archive.format, 'DOCSP3');
  assert.equal(archive.needsPassphrase, true);

  const { zip, vault } = await archive.unlock('fixture-pass');
  assert.equal(vault.vaults.length, 1);
  const [profile] = vault.vaults[0].profiles;
  const [doc] = profile.documents;
  assert.equal(doc.name, 'CrossPlatform');
  // Its only page is the document's own file, written once (SPEC.md §4.1).
  assert.equal(doc.files.length, 1);
  assert.equal(decode(await zip.bytes(doc.files[0].entry)), 'hello from android');
  assert.equal(zip.entries.filter((e) => e.name.startsWith('files/')).length, 1);
});

test('refuses the Android archive with another passphrase', async () => {
  const archive = await inspect(await fixture('android-v3.docsly'));
  await assert.rejects(archive.unlock('fixture-pass '), code('AUTH_FAILED'));
});

test('opens a DOCSK1/DOCSP2 archive', async () => {
  const archive = await inspect(await fixture('v2-appkey.docsly'));
  assert.equal(archive.format, 'DOCSP2');
  const { zip, vault } = await archive.unlock('migration-test-passphrase');
  const docs = vault.vaults.flatMap((v) => v.profiles.flatMap((p) => [
    ...p.documents,
    ...p.folders.flatMap(function all(f) { return [...f.documents, ...f.children.flatMap(all)]; }),
  ]));
  const names = [...new Set(docs.map((d) => d.name))].sort();
  assert.ok(names.includes('Passport'), names.join(', '));
  for (const d of docs) for (const f of d.files) assert.equal(f.missing, false, `${d.name}: ${f.entry}`);
  for (const d of docs) for (const f of d.files) {
    assert.equal((await zip.bytes(f.entry)).length, zip.get(f.entry).size);
  }
});

test('refuses the DOCSK1/DOCSP2 archive with another passphrase', async () => {
  const archive = await inspect(await fixture('v2-appkey.docsly'));
  await assert.rejects(archive.unlock('migration-test'), code('AUTH_FAILED'));
});

test('a document file no page refers to comes first, as the app puts it back on unlock', async () => {
  const archive = await inspect(await fixture('v2-appkey.docsly'));
  const { vault } = await archive.unlock('migration-test-passphrase');
  const passport = allDocuments(vault).find((d) => d.name === 'Passport');
  assert.deepEqual(passport.files.map((f) => f.entry), ['files/doc_1', 'files/page_1', 'files/page_2']);
});

test('every file a document refers to is written out', async () => {
  for (const [name, pass] of [['android-v3.docsly', 'fixture-pass'], ['v2-appkey.docsly', 'migration-test-passphrase']]) {
    const { zip, vault } = await (await inspect(await fixture(name))).unlock(pass);
    const layout = await layoutFor(zip, vault);
    const written = new Set(layout.files.map((f) => f.entry));
    const db = JSON.parse(new TextDecoder().decode(await zip.bytes('database.json')));
    const ids = new Set(db.documents.map((d) => d.id));
    const referenced = new Set([
      ...db.documents.map((d) => d.fileName),
      ...(db.documentPages ?? []).filter((p) => ids.has(p.documentId)).map((p) => p.fileName),
    ]);
    assert.deepEqual([...referenced].filter((e) => !written.has(e)), [], name);
  }
});

// ios-v3.docsly: Docsly for iOS's own writer — a folder export made by the app's folder-export test.
// Names carry that test's random marker,
// so they are matched by their ending.
test('opens an archive written by the iOS app', async () => {
  const archive = await inspect(await fixture('ios-v3.docsly'));
  assert.equal(archive.format, 'DOCSP3');
  assert.equal(archive.needsPassphrase, true);
  await assert.rejects(archive.unlock('ios-fixture'), code('AUTH_FAILED'));

  const { zip, vault } = await archive.unlock('ios-fixture-pass');
  const ends = (suffix) => (x) => x.name.endsWith(`-${suffix}`);
  assert.equal(vault.vaults.length, 1);
  const [main] = vault.vaults;
  const [profile] = main.profiles;

  const docsFolder = profile.folders.find(ends('Документы'));
  assert.ok(docsFolder, profile.folders.map((f) => f.name).join(', '));
  const kids = docsFolder.children.find(ends('Kids'));
  assert.ok(kids);
  const passportInDocs = docsFolder.documents.find(ends('Паспорт'));
  assert.ok(passportInDocs, 'the passport is in Документы');
  assert.ok(kids.documents.find(ends('Паспорт')), 'and in Kids');
  assert.deepEqual(passportInDocs.tags.map((t) => t.name.replace(/^.*-/, '')), ['Tag']);
  assert.ok(decode(await zip.bytes(passportInDocs.files[0].entry)).startsWith('%PDF-1.4'));

  const scan = allDocuments(vault).find(ends('Скан'));
  assert.equal(scan.files.length, 2, 'two pages, page 0 on the document file, not three');
  const [p0, p1] = await Promise.all(scan.files.map((f) => zip.bytes(f.entry)));
  assert.ok(decode(p0).endsWith('page-0') && decode(p1).endsWith('page-1'));

  assert.equal(main.inbox.length, 1);
  assert.ok(main.inbox[0].name.endsWith('-Loose'));

  const layout = await layoutFor(zip, vault);
  for (const d of allDocuments(vault)) for (const f of d.files) {
    assert.ok(layout.files.some((x) => x.entry === f.entry), `${d.name}: ${f.entry} laid out`);
  }
});

function allDocuments(vault) {
  const out = [];
  const walk = (f) => { out.push(...f.documents); f.children.forEach(walk); };
  for (const v of vault.vaults) {
    out.push(...v.inbox);
    for (const p of v.profiles) { out.push(...p.documents); p.folders.forEach(walk); }
  }
  return out;
}
