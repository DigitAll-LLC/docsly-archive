import { ErrorCode, fail } from './errors.js';

// Turns metadata.json and database.json into a tree (SPEC.md §5, §6). Absent and null are the same
// everywhere, and unknown keys are ignored.

export const HOME_FOLDER = -1;
export const INBOX_FOLDER = -2;

const LEGACY_FOLDER_TYPES = { personal: 'identity', banking: 'finance', deals: 'finance' };
const FOLDER_TYPES = new Set(['custom', 'identity', 'finance', 'medicine', 'vehicles', 'real_estate', 'travel',
  'education', 'insurance', 'work', 'photo', 'inbox']);

const utf8 = new TextDecoder('utf-8', { fatal: true });

// A database of tens of thousands of documents is a few megabytes; anything near this is not one.
const MAX_JSON = 256 * 1024 * 1024;
/** How deep folders may nest; SPEC.md §6.2. */
const MAX_FOLDER_DEPTH = 256;

async function readJson(zip, name) {
  if (zip.get(name).size > MAX_JSON) fail(ErrorCode.BAD_DATABASE, `${name} is too large`);
  return parseJson(await zip.bytes(name), name);
}

function parseJson(bytes, name) {
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch (e) {
    fail(ErrorCode.BAD_DATABASE, `${name} is not valid JSON`, e);
  }
}

const present = (v) => v !== undefined && v !== null;

function field(row, key, where, check, fallback) {
  const value = row[key];
  if (!present(value)) {
    if (fallback === undefined) fail(ErrorCode.BAD_DATABASE, `${where}: "${key}" is missing`);
    return fallback;
  }
  if (!check(value)) fail(ErrorCode.BAD_DATABASE, `${where}: "${key}" has the wrong type`);
  return value;
}

const isInt = (v) => Number.isSafeInteger(v);
const isString = (v) => typeof v === 'string';
const isBool = (v) => typeof v === 'boolean';

const int = (row, key, where, fallback) => field(row, key, where, isInt, fallback);
const string = (row, key, where, fallback) => field(row, key, where, isString, fallback);
const bool = (row, key, where, fallback) => field(row, key, where, isBool, fallback);
const optional = (row, key, where, check) => field(row, key, where, check, null);

function rows(db, key, required) {
  const value = db[key];
  if (!present(value)) {
    if (required) fail(ErrorCode.BAD_DATABASE, `database.json has no "${key}"`);
    return [];
  }
  if (!Array.isArray(value)) fail(ErrorCode.BAD_DATABASE, `database.json: "${key}" is not an array`);
  return value.map((row, i) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      fail(ErrorCode.BAD_DATABASE, `database.json: ${key}[${i}] is not an object`);
    }
    return [row, `${key}[${i}]`];
  });
}

function parseMetadata(json) {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    fail(ErrorCode.BAD_DATABASE, 'metadata.json is not an object');
  }
  const w = 'metadata.json';
  return {
    version: int(json, 'version', w, 1),
    createdAt: int(json, 'createdAt', w, null),
    documentCount: int(json, 'documentCount', w, null),
    partial: bool(json, 'partial', w, false),
    withProfiles: bool(json, 'withProfiles', w, true),
  };
}

/**
 * SPEC.md §6.2, the rule the apps apply on restore: a folder whose own id is unique keeps a parent
 * that exists (the last row of that id) in the same vault and stored profile, unless following
 * parents leads back to the folder itself.
 */
export function resolveParents(folders) {
  const counts = new Map();
  for (const f of folders) counts.set(f.id, (counts.get(f.id) ?? 0) + 1);
  // As in the apps: for a repeated id the last row wins the lookup.
  const byId = new Map(folders.map((f) => [f.id, f]));
  const parent = new Map();
  for (const f of folders) {
    const p = f.parentId === null ? undefined : byId.get(f.parentId);
    const keep = counts.get(f.id) === 1 && p !== undefined &&
      p.isDecoy === f.isDecoy && p.storedProfileId === f.storedProfileId;
    parent.set(f.id, keep ? p.id : null);
  }
  // Every member of a cycle is found first and cleared afterwards, so the outcome does not depend
  // on the order of the array. Each folder is walked once: a walk stops at a folder an earlier walk
  // already settled, and when it meets itself, the part from that folder on is the cycle.
  const onCycle = [];
  const settled = new Set();
  for (const start of parent.keys()) {
    const path = [];
    const at = new Map();
    for (let id = start; id !== null && id !== undefined && !settled.has(id); id = parent.get(id)) {
      if (at.has(id)) {
        onCycle.push(...path.slice(at.get(id)));
        break;
      }
      at.set(id, path.length);
      path.push(id);
    }
    for (const id of path) settled.add(id);
  }
  for (const id of onCycle) parent.set(id, null);
  return parent;
}

function compareBy(...keys) {
  return (a, b) => {
    for (const k of keys) {
      const x = typeof k === 'function' ? k(a) : a[k];
      const y = typeof k === 'function' ? k(b) : b[k];
      if (x < y) return -1;
      if (x > y) return 1;
    }
    return 0;
  };
}

/**
 * @param zip      an opened payload (see zip.js)
 * @returns        { metadata, vaults: [main, second?] }, where each vault is
 *                 { isDecoy, inbox: Document[], profiles: [{ profile, folders: Folder[], documents: Document[] }] }
 */
export async function readVault(zip) {
  const metadata = parseMetadata(zip.has('metadata.json') ? await readJson(zip, 'metadata.json') : {});
  const db = await readJson(zip, 'database.json');
  if (db === null || typeof db !== 'object' || Array.isArray(db)) {
    fail(ErrorCode.BAD_DATABASE, 'database.json is not an object');
  }

  const profiles = new Map();
  for (const [r, w] of rows(db, 'profiles', false)) {
    profiles.set(int(r, 'id', w), {
      id: int(r, 'id', w),
      name: string(r, 'name', w, ''),
      color: string(r, 'color', w, ''),
      sortOrder: int(r, 'sortOrder', w, 0),
    });
  }

  // The second vault is one profile, whatever its rows say (SPEC.md §6.6).
  const profileOf = (isDecoy, profileId) => (isDecoy ? 0 : profileId);

  const tags = new Map();
  for (const [r, w] of rows(db, 'familyMembers', false)) {
    tags.set(int(r, 'id', w), { id: int(r, 'id', w), name: string(r, 'name', w, ''), color: string(r, 'color', w, '') });
  }

  const folderList = rows(db, 'folders', true).map(([r, w]) => {
    const type = string(r, 'type', w, 'custom');
    const known = LEGACY_FOLDER_TYPES[type] ?? type;
    const isDecoy = bool(r, 'isDecoy', w, false);
    const storedProfileId = int(r, 'profileId', w, 0);
    return {
      id: int(r, 'id', w),
      name: string(r, 'name', w, ''),
      type: FOLDER_TYPES.has(known) ? known : 'custom',
      sortOrder: int(r, 'sortOrder', w, 0),
      isLocked: bool(r, 'isLocked', w, false),
      isHidden: bool(r, 'isHidden', w, false),
      isDecoy,
      storedProfileId,
      profileId: profileOf(isDecoy, storedProfileId),
      parentId: optional(r, 'parentId', w, isInt),
      createdAt: int(r, 'createdAt', w, 0),
      children: [],
      documents: [],
    };
  });
  const parents = resolveParents(folderList);
  const folders = new Map();
  for (const f of folderList) {
    // A repeated id has no parent; the last row stands for it, as in resolveParents.
    folders.set(f.id, f);
    f.parentId = parents.get(f.id);
  }
  // Everything that walks the tree afterwards recurses, so a nesting no app makes is refused here.
  const depth = new Map();
  for (const start of parents.keys()) {
    const path = [];
    let id = start;
    while (id !== null && !depth.has(id)) {
      path.push(id);
      id = parents.get(id);
    }
    let d = id === null ? 0 : depth.get(id);
    for (let i = path.length - 1; i >= 0; i--) {
      depth.set(path[i], ++d);
      if (d > MAX_FOLDER_DEPTH) fail(ErrorCode.BAD_DATABASE, `folders nest deeper than ${MAX_FOLDER_DEPTH} levels`);
    }
  }

  const pagesByDocument = new Map();
  for (const [r, w] of rows(db, 'documentPages', false)) {
    const documentId = int(r, 'documentId', w);
    const page = {
      id: int(r, 'id', w),
      pageIndex: int(r, 'pageIndex', w, 0),
      entry: string(r, 'fileName', w),
      size: int(r, 'fileSize', w, 0),
    };
    if (!pagesByDocument.has(documentId)) pagesByDocument.set(documentId, []);
    pagesByDocument.get(documentId).push(page);
  }

  // Archives written before August 2026 stored page 0 as an entry of its own with the document file's
  // bytes, so a page with the same checksum and size already is that file (SPEC.md §6.4).
  const isDetached = (entry, pages) => {
    if (!zip.has(entry) || pages.some((p) => p.entry === entry)) return false;
    const own = zip.get(entry);
    return !pages.some((p) => {
      if (!zip.has(p.entry)) return false;
      const page = zip.get(p.entry);
      return page.crc === own.crc && page.size === own.size;
    });
  };

  const documents = new Map();
  for (const [r, w] of rows(db, 'documents', true)) {
    const id = int(r, 'id', w);
    if (documents.has(id)) fail(ErrorCode.BAD_DATABASE, `${w}: document ${id} occurs twice`);
    const isDecoy = bool(r, 'isDecoy', w, false);
    const tagIds = [...field(r, 'memberIds', w, (v) => Array.isArray(v) && v.every(isInt), [])];
    const legacyTag = optional(r, 'familyMemberId', w, isInt);
    if (legacyTag !== null && !tagIds.includes(legacyTag)) tagIds.push(legacyTag);
    const pages = (pagesByDocument.get(id) ?? []).sort(compareBy('pageIndex', 'id'));
    const own = { entry: string(r, 'fileName', w), size: int(r, 'fileSize', w, 0) };
    // SPEC.md §6.4: the pages if there are any, the document's own file otherwise — and its own file
    // first when no page holds it, which is what the apps restore it as.
    const files = pages.length > 0
      ? [...(isDetached(own.entry, pages) ? [own] : []), ...pages.map((p) => ({ entry: p.entry, size: p.size }))]
      : [own];
    for (const f of files) f.missing = !zip.has(f.entry);
    documents.set(id, {
      id,
      name: string(r, 'name', w, ''),
      mimeType: string(r, 'mimeType', w, 'application/octet-stream'),
      createdAt: int(r, 'createdAt', w, 0),
      sortOrder: int(r, 'sortOrder', w, 0),
      isFavorite: bool(r, 'isFavorite', w, false),
      isDecoy,
      profileId: profileOf(isDecoy, int(r, 'profileId', w, 0)),
      tags: tagIds.map((t) => tags.get(t)).filter(Boolean),
      thumbnail: optional(r, 'thumbnailFileName', w, isString),
      files,
      inInbox: false,
      folderIds: [],
    });
  }

  for (const [r, w] of rows(db, 'documentFolders', false)) {
    const doc = documents.get(int(r, 'documentId', w));
    if (!doc) continue;
    const folderId = int(r, 'folderId', w);
    const order = int(r, 'sortOrder', w, 0);
    if (folderId === INBOX_FOLDER) {
      doc.inInbox = true;
      doc.inboxOrder = order;
      continue;
    }
    const folder = folders.get(folderId);
    if (!folder || folder.isDecoy !== doc.isDecoy || doc.folderIds.includes(folderId)) continue;
    doc.folderIds.push(folderId);
    folder.documents.push({ doc, order });
  }

  // Assemble: second vault apart from the main one, profiles inside each, the Inbox per vault.
  const vaults = [false, true].map((isDecoy) => ({ isDecoy, inbox: [], profiles: new Map() }));
  const vaultOf = (isDecoy) => vaults[isDecoy ? 1 : 0];
  const placeOf = (isDecoy, profileId) => {
    const v = vaultOf(isDecoy);
    if (!v.profiles.has(profileId)) {
      v.profiles.set(profileId, {
        profile: profiles.get(profileId) ?? { id: profileId, name: '', color: '', sortOrder: profileId },
        folders: [],
        documents: [],
      });
    }
    return v.profiles.get(profileId);
  };

  for (const f of folders.values()) {
    f.documents = f.documents.sort(compareBy('order', (x) => x.doc.id)).map((x) => x.doc);
    if (f.parentId === null) placeOf(f.isDecoy, f.profileId).folders.push(f);
    else folders.get(f.parentId).children.push(f);
  }
  for (const doc of documents.values()) {
    if (doc.inInbox) vaultOf(doc.isDecoy).inbox.push(doc);
    // A document in no folder, including one whose links all point at folders that are not in the
    // archive, is shown at the top of its profile rather than lost.
    if (!doc.inInbox && doc.folderIds.length === 0) placeOf(doc.isDecoy, doc.profileId).documents.push(doc);
  }

  const byFolderOrder = compareBy('sortOrder', 'name', 'id');
  const sortTree = (list) => {
    list.sort(byFolderOrder);
    for (const f of list) sortTree(f.children);
  };
  // Empty folders count as content: they are the user's structure.
  const hasContent = (v) => v.inbox.length > 0 || v.profiles.size > 0;
  const result = vaults
    .filter((v) => hasContent(v) || (!v.isDecoy && !hasContent(vaults[1])))
    .map((v) => {
      v.inbox.sort(compareBy((d) => d.inboxOrder, 'id'));
      const list = [...v.profiles.values()].sort(compareBy((p) => p.profile.sortOrder, (p) => p.profile.id));
      for (const p of list) {
        sortTree(p.folders);
        p.documents.sort(compareBy('sortOrder', 'id'));
      }
      return { isDecoy: v.isDecoy, inbox: v.inbox, profiles: list };
    });

  return { metadata, vaults: result, documentCount: documents.size, folderCount: folders.size };
}
