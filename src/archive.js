import { ErrorCode, fail } from './errors.js';
import { HEADER_SIZE, MAGIC, OPEN_ITERATIONS, OPEN_PASSPHRASE, openDocsp3, parseHeader, startsWith } from './docsp3.js';
import { DOCSK1_MAGIC, DOCSP2_MAGIC, docsp2Iterations, openDocsp2, unwrapAppKey } from './legacy.js';
import { bytesSource, readAll } from './source.js';
import { readVault } from './vault.js';
import { openZip } from './zip.js';

const ZIP_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

/**
 * The older formats are one encrypted block, so they are read whole. The apps wrote them from memory
 * on a phone; a file far beyond that is refused rather than loaded.
 */
const MAX_SINGLE_BLOCK = 1024 * 1024 * 1024;

async function readSingleBlock(source) {
  if (source.size > MAX_SINGLE_BLOCK) {
    fail(ErrorCode.UNSUPPORTED, 'This archive is too large for its format (more than 1 GiB in one block)');
  }
  return readAll(source);
}

/**
 * Recognises an archive without a passphrase.
 *
 *   const archive = await inspect(source);
 *   if (archive.needsPassphrase) ...ask...
 *   const { zip, vault } = await archive.unlock(passphrase);
 *
 * `format` is DOCSP3, DOCSP2 (inside DOCSK1 or bare) or ZIP (an archive from before passphrases
 * were required). `open` is true for a file shared without a password (SPEC.md §2.5); `unprotected`
 * is true for a ZIP, which no passphrase ever protected (SPEC.md §3.2).
 */

export async function inspect(source) {
  const head = await source.read(0, Math.min(HEADER_SIZE, source.size));

  if (startsWith(head, MAGIC)) {
    if (head.length < HEADER_SIZE) fail(ErrorCode.TRUNCATED, 'The archive header is incomplete');
    const { iterations } = parseHeader(head);
    const open = iterations === OPEN_ITERATIONS;
    return described({ format: 'DOCSP3', needsPassphrase: !open, open },
      (passphrase) => openDocsp3(source, open ? OPEN_PASSPHRASE : passphrase));
  }

  if (startsWith(head, DOCSK1_MAGIC)) {
    const inner = await unwrapAppKey(await readSingleBlock(source));
    if (startsWith(inner, DOCSP2_MAGIC)) {
      docsp2Iterations(inner);
      return described({ format: 'DOCSP2', needsPassphrase: true },
        async (passphrase) => bytesSource(await openDocsp2(inner, passphrase)));
    }
    if (startsWith(inner, ZIP_MAGIC)) {
      return described({ format: 'ZIP', unprotected: true }, async () => bytesSource(inner));
    }
    // The PIN layer of mid-2026 builds (SPEC.md §3.3).
    fail(ErrorCode.UNSUPPORTED, 'This archive comes from a pre-release build and is not supported');
  }

  if (startsWith(head, DOCSP2_MAGIC)) {
    const bytes = await readSingleBlock(source);
    docsp2Iterations(bytes);
    return described({ format: 'DOCSP2', needsPassphrase: true },
      async (passphrase) => bytesSource(await openDocsp2(bytes, passphrase)));
  }

  if (startsWith(head, ZIP_MAGIC)) return described({ format: 'ZIP', unprotected: true }, async () => source);

  fail(ErrorCode.NOT_AN_ARCHIVE, 'This is not a Docsly archive');
}

function described({ format, needsPassphrase = false, open = false, unprotected = false }, decrypt) {
  return {
    format,
    needsPassphrase,
    open,
    unprotected,
    async unlock(passphrase) {
      if (needsPassphrase && (typeof passphrase !== 'string' || passphrase.length === 0)) {
        fail(ErrorCode.PASSPHRASE_REQUIRED, 'This archive needs its passphrase');
      }
      const payload = await decrypt(passphrase);
      const zip = await openZip(payload);
      if (!zip.has('database.json')) fail(ErrorCode.BAD_DATABASE, 'The archive has no database.json');
      const vault = await readVault(zip);
      return { payload, zip, vault };
    },
  };
}
