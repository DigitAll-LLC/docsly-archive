// Where each file goes when a vault is written out as folders. The format does not prescribe this:
// one directory per folder, a document in several folders is written into each, and a document with
// several pages becomes a directory of its pages.

export const DEFAULT_LABELS = Object.freeze({
  mainVault: 'Main vault',
  secondVault: 'Second vault',
  inbox: 'Inbox',
  untitled: 'Untitled',
  profile: 'Profile',
});

const MIME_EXTENSIONS = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/gif': 'gif',
  'image/tiff': 'tif',
  'image/bmp': 'bmp',
  'text/plain': 'txt',
  'application/zip': 'zip',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

/** The type a file's first bytes declare, for the formats a document vault actually holds. */
export function sniffExtension(head) {
  const at = (offset, ...bytes) => bytes.every((b, i) => head[offset + i] === b);
  if (at(0, 0x25, 0x50, 0x44, 0x46)) return 'pdf';
  if (at(0, 0xff, 0xd8, 0xff)) return 'jpg';
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return 'png';
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return 'webp';
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return 'gif';
  if (at(4, 0x66, 0x74, 0x79, 0x70)) {
    const brand = String.fromCharCode(...head.subarray(8, 12));
    if (['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return 'heic';
  }
  if (at(0, 0x49, 0x49, 0x2a, 0x00) || at(0, 0x4d, 0x4d, 0x00, 0x2a)) return 'tif';
  return null;
}

export function extensionFor(mimeType, head) {
  return (head && sniffExtension(head)) ?? MIME_EXTENSIONS[mimeType.toLowerCase().split(';')[0].trim()] ?? null;
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(\..*)?$/i;

// Linux allows 255 bytes in a name. This leaves room for " (99)" and an extension.
const MAX_NAME_BYTES = 200;
const encoder = new TextEncoder();

function truncateBytes(name, max) {
  if (encoder.encode(name).length <= max) return name;
  let out = '';
  let bytes = 0;
  for (const ch of name) {
    const n = encoder.encode(ch).length;
    if (bytes + n > max) break;
    out += ch;
    bytes += n;
  }
  return out;
}

const tidy = (name) => name.trim().replace(/[. ]+$/, '');

/** One path component, safe on Windows, macOS and Linux, and never a hidden file. */
export function safeName(raw, fallback) {
  let name = tidy((raw ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f-\u009f/\\:*?"<>|]/g, '_'));
  name = tidy(truncateBytes(name, MAX_NAME_BYTES));
  name = name.replace(/^\.+/, (dots) => '_'.repeat(dots.length));
  if (name === '') name = fallback;
  if (RESERVED.test(name)) name = '_' + name;
  return name;
}

/**
 * Two names a file system may treat as one. Case-insensitive systems fold more than toLowerCase()
 * does (Turkish dotless ı, final sigma), so both directions are applied.
 */
export function nameKey(name) {
  return name.normalize('NFC').toUpperCase().toLowerCase();
}

function splitExtension(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

/** Hands out names unique within one directory, ignoring case: "a.pdf", "a (2).pdf", ... */
class Directory {
  #taken = new Set();

  claim(name) {
    const [stem, ext] = splitExtension(name);
    let candidate = name;
    for (let n = 2; this.#taken.has(nameKey(candidate)); n++) candidate = `${stem} (${n})${ext}`;
    this.#taken.add(nameKey(candidate));
    return candidate;
  }
}

/**
 * Plans the output for a vault read by readVault().
 *
 * @param heads  Map from ZIP entry name to its first bytes, used to pick extensions. Entries absent
 *               from it fall back to the document's MIME type.
 * @returns      { directories: string[][], files: { path: string[], entry, size, document }[], missing: [] }
 */
export function planLayout(vault, { labels = DEFAULT_LABELS, heads = new Map() } = {}) {
  const directories = [];
  const files = [];
  const missing = [];

  const both = vault.vaults.length > 1;

  function writeDocument(doc, base, dir) {
    const present = doc.files.filter((f) => !f.missing);
    for (const f of doc.files) if (f.missing) missing.push({ document: doc, entry: f.entry });
    if (present.length === 0) return;

    const stemFor = (name, ext) => {
      // Imported files often keep their extension in the name; do not double it.
      if (ext && name.toLowerCase().endsWith('.' + ext)) return name;
      return ext ? `${name}.${ext}` : name;
    };
    const title = safeName(doc.name, labels.untitled);

    if (present.length === 1) {
      const f = present[0];
      const name = dir.claim(stemFor(title, extensionFor(doc.mimeType, heads.get(f.entry))));
      files.push({ path: [...base, name], entry: f.entry, size: f.size, document: doc });
      return;
    }
    const folderName = dir.claim(title);
    const path = [...base, folderName];
    directories.push(path);
    const pages = new Directory();
    const width = String(present.length).length;
    present.forEach((f, i) => {
      const number = String(i + 1).padStart(width, '0');
      const name = pages.claim(stemFor(number, extensionFor(doc.mimeType, heads.get(f.entry))));
      files.push({ path: [...path, name], entry: f.entry, size: f.size, document: doc });
    });
  }

  function writeFolder(folder, base, parentDir) {
    const path = [...base, parentDir.claim(safeName(folder.name, labels.untitled))];
    directories.push(path);
    const dir = new Directory();
    for (const child of folder.children) writeFolder(child, path, dir);
    for (const doc of folder.documents) writeDocument(doc, path, dir);
  }

  const top = new Directory();
  for (const v of vault.vaults) {
    let base = [];
    let dir = top;
    if (both) {
      base = [top.claim(v.isDecoy ? labels.secondVault : labels.mainVault)];
      directories.push(base);
      dir = new Directory();
    }
    // Reserve the vault-level names first so a user folder called "Inbox" is the one renamed.
    const inboxName = v.inbox.length > 0 ? dir.claim(labels.inbox) : null;
    const nonEmpty = v.profiles.filter((p) => p.folders.length > 0 || p.documents.length > 0);
    const split = nonEmpty.length > 1;
    for (const p of nonEmpty) {
      let pBase = base;
      let pDir = dir;
      if (split) {
        const fallback = `${labels.profile} ${p.profile.id + 1}`;
        pBase = [...base, dir.claim(safeName(p.profile.name, fallback))];
        directories.push(pBase);
        pDir = new Directory();
      }
      for (const f of p.folders) writeFolder(f, pBase, pDir);
      for (const doc of p.documents) writeDocument(doc, pBase, pDir);
    }
    if (inboxName) {
      const path = [...base, inboxName];
      directories.push(path);
      const inboxDir = new Directory();
      for (const doc of v.inbox) writeDocument(doc, path, inboxDir);
    }
  }
  return { directories, files, missing };
}

/** Every file entry a layout will need the first bytes of. */
export function entriesNeedingHeads(vault) {
  const out = new Set();
  const visitDoc = (d) => d.files.forEach((f) => !f.missing && out.add(f.entry));
  const visitFolder = (f) => {
    f.children.forEach(visitFolder);
    f.documents.forEach(visitDoc);
  };
  for (const v of vault.vaults) {
    v.inbox.forEach(visitDoc);
    for (const p of v.profiles) {
      p.folders.forEach(visitFolder);
      p.documents.forEach(visitDoc);
    }
  }
  return out;
}

/** The first bytes of an entry, enough for sniffExtension. */
export async function readHead(zip, entry, length = 16) {
  const reader = zip.stream(entry).getReader();
  const out = new Uint8Array(length);
  let at = 0;
  try {
    while (at < length) {
      const { done, value } = await reader.read();
      if (done) break;
      const n = Math.min(value.length, length - at);
      out.set(value.subarray(0, n), at);
      at += n;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return out.subarray(0, at);
}
