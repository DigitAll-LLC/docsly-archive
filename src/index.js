import { entriesNeedingHeads, planLayout, readHead } from './layout.js';

export { inspect } from './archive.js';
export { DocslyError, ErrorCode } from './errors.js';
export { bytesSource, blobSource } from './source.js';
export { DEFAULT_LABELS, planLayout, safeName, sniffExtension } from './layout.js';
export { writeZip } from './zipwriter.js';
export { resolveParents } from './vault.js';

/** The output layout, with file extensions taken from each file's first bytes. */
export async function layoutFor(zip, vault, options = {}) {
  const heads = new Map();
  for (const entry of entriesNeedingHeads(vault)) heads.set(entry, await readHead(zip, entry));
  return planLayout(vault, { ...options, heads });
}

/** A layout as items for writeZip(). */
export function zipItems(zip, layout) {
  return [
    ...layout.directories.map((path) => ({ path, directory: true, modified: Date.now() })),
    ...layout.files.map((f) => {
      const entry = zip.get(f.entry);
      return {
        path: f.path,
        size: entry.size,
        crc: entry.crc,
        modified: f.document.createdAt,
        open: () => zip.stream(f.entry),
      };
    }),
  ];
}
