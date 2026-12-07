#!/usr/bin/env node
import { mkdir, open, readdir, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import process from 'node:process';
import { DocslyError, ErrorCode, inspect, layoutFor, writeZip, zipItems } from '../src/index.js';
import { checkRange } from '../src/source.js';

const USAGE = `Usage: docsly <archive.docsly> [options]

Without options, lists what the archive contains.

  -o, --out <dir>       extract the documents into <dir>, which must be empty or not exist
      --zip <file>      write the documents, laid out in folders, as a ZIP file
      --raw <file>      write the decrypted archive payload (ZIP) unchanged
      --passphrase-stdin
                        read the passphrase from the first line of standard input
  -h, --help            show this help
`;

const MESSAGES = {
  [ErrorCode.NOT_AN_ARCHIVE]: 'This file is not a Docsly archive.',
  [ErrorCode.AUTH_FAILED]: 'Wrong passphrase, or the file is damaged.',
  [ErrorCode.PASSPHRASE_REQUIRED]: 'This archive needs its passphrase.',
  [ErrorCode.TRUNCATED]: 'The file is incomplete.',
};

function parseArgs(argv) {
  const args = { file: null, out: null, zip: null, raw: null, stdin: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '-h' || a === '--help') args.help = true;
    else if (a === '-o' || a === '--out') args.out = value();
    else if (a === '--zip') args.zip = value();
    else if (a === '--raw') args.raw = value();
    else if (a === '--passphrase-stdin') args.stdin = true;
    else if (a.startsWith('-')) throw new UsageError(`Unknown option ${a}`);
    else if (args.file === null) args.file = a;
    else throw new UsageError('Only one archive at a time');
  }
  if (!args.help && args.file === null) throw new UsageError('No archive given');
  if ([args.out, args.zip, args.raw].filter(Boolean).length > 1) throw new UsageError('Choose one of --out, --zip, --raw');
  return args;
}

class UsageError extends Error {}

async function fileSource(path) {
  const handle = await open(path, 'r');
  const { size } = await handle.stat();
  return {
    handle,
    source: {
      size,
      async read(offset, length) {
        checkRange(offset, length, size);
        const buffer = new Uint8Array(length);
        let at = 0;
        while (at < length) {
          const { bytesRead } = await handle.read(buffer, at, length - at, offset + at);
          if (bytesRead === 0) throw new DocslyError(ErrorCode.TRUNCATED, 'The file changed while it was being read');
          at += bytesRead;
        }
        return buffer;
      },
    },
  };
}

async function readStdinLine() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
    if (chunk.includes(0x0a)) break;
  }
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0];
}

/** Reads a line from the terminal without echoing it. */
function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    if (!input.isTTY) {
      reject(new UsageError('No terminal to ask for the passphrase; use --passphrase-stdin'));
      return;
    }
    process.stderr.write(question);
    let value = '';
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    const finish = (error) => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (text) => {
      for (const ch of text) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003') return finish(new UsageError('Cancelled'));
        if (ch === '\u007f' || ch === '\b') value = [...value].slice(0, -1).join('');
        else if (ch >= ' ') value += ch;
      }
    };
    input.on('data', onData);
  });
}

/**
 * Creates the file at its final path, failing rather than replacing anything already there, and
 * removes it again if writing fails. There is no temporary name to collide with a document's.
 */
async function writeToNewFile(path, write) {
  const out = await open(path, 'wx');
  try {
    await write(out);
    await out.close();
  } catch (e) {
    await out.close().catch(() => {});
    await rm(path, { force: true });
    throw e;
  }
}

const writeStreamToFile = (stream, path) => writeToNewFile(path, async (out) => {
  for await (const chunk of stream) await out.write(chunk);
});

/** Text from an archive, safe to print: no terminal control sequences, no bidi overrides. */
function printable(text) {
  return String(text).replace(/[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, '?');
}

async function ensureEmptyDirectory(dir) {
  try {
    if ((await readdir(dir)).length > 0) throw new UsageError(`${dir} is not empty`);
  } catch (e) {
    if (e.code === 'ENOTDIR') throw new UsageError(`${dir} is not a directory`);
    if (e.code !== 'ENOENT') throw e;
    await mkdir(dir, { recursive: true });
  }
}

async function ensureAbsent(path) {
  try {
    await stat(path);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  throw new UsageError(`${path} already exists`);
}

function printTree(vault, layout) {
  for (const dir of layout.directories) console.log(printable(`${dir.join('/')}/`));
  for (const f of layout.files) console.log(printable(`${f.path.join('/')}  (${f.size} bytes)`));
  const v = vault.metadata;
  console.log(`\n${vault.documentCount} documents, ${vault.folderCount} folders` +
    (v.createdAt ? `, made ${new Date(v.createdAt).toISOString()}` : '') + (v.partial ? ', partial' : ''));
}

let unlocked = false;

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const { handle, source } = await fileSource(args.file);
  try {
    const archive = await inspect(source);
    let passphrase;
    // With no passphrase to get wrong, a failed tag can only be damage.
    if (!archive.needsPassphrase) unlocked = true;
    if (archive.needsPassphrase) {
      passphrase = args.stdin ? await readStdinLine() : await promptHidden(`Passphrase for ${basename(args.file)}: `);
    } else if (archive.open) {
      console.error('Note: this archive was shared without a password; anyone with the file can open it.');
    } else if (archive.unprotected) {
      console.error('Note: this archive comes from an early version of the app and has no password.');
    }
    const { payload, zip, vault } = await archive.unlock(passphrase);
    // The passphrase is proven once unlock() returns; a chunk that fails after this is damage.
    unlocked = true;

    if (args.raw) {
      await ensureAbsent(args.raw);
      const chunk = 1024 * 1024;
      let position = 0;
      await writeStreamToFile(new ReadableStream({
        async pull(controller) {
          if (position >= payload.size) return controller.close();
          const n = Math.min(chunk, payload.size - position);
          controller.enqueue(await payload.read(position, n));
          position += n;
        },
      }), args.raw);
      console.error(`Wrote ${args.raw}`);
      return 0;
    }

    const layout = await layoutFor(zip, vault);
    for (const m of layout.missing) {
      console.error(printable(`Warning: "${m.document.name}" refers to ${m.entry}, which is not in the archive`));
    }

    if (args.zip) {
      await ensureAbsent(args.zip);
      await writeToNewFile(args.zip, (out) => writeZip(zipItems(zip, layout), { write: (b) => out.write(b) }));
      console.error(`Wrote ${layout.files.length} files to ${args.zip}`);
      return layout.missing.length > 0 ? 3 : 0;
    }

    if (args.out) {
      await ensureEmptyDirectory(args.out);
      for (const dir of layout.directories) await mkdir(join(args.out, ...dir), { recursive: true });
      for (const f of layout.files) await writeStreamToFile(zip.stream(f.entry), join(args.out, ...f.path));
      console.error(`Extracted ${layout.files.length} files into ${args.out}`);
      return layout.missing.length > 0 ? 3 : 0;
    }

    printTree(vault, layout);
    return layout.missing.length > 0 ? 3 : 0;
  } finally {
    await handle.close();
  }
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => {
    if (e instanceof UsageError) {
      process.stderr.write(`${e.message}\n\n${USAGE}`);
      process.exitCode = 2;
    } else if (e instanceof DocslyError) {
      const message = unlocked && e.code === ErrorCode.AUTH_FAILED
        ? 'The archive is damaged: part of it fails its integrity check.'
        : MESSAGES[e.code] ?? e.message;
      process.stderr.write(`${printable(message)}\n`);
      process.exitCode = 1;
    } else if (e?.code === 'ENAMETOOLONG') {
      // Folders nested deep enough under long names run past what the file system takes in one path.
      process.stderr.write(`A path is too long for this file system; stopped at ${printable(e.path ?? e.message)}\n`);
      process.exitCode = 1;
    } else if (e?.code === 'EEXIST') {
      // Two names the file system treats as one, which the layout did not foresee: nothing is replaced.
      process.stderr.write(`${printable(e.path ?? e.message)} already exists; stopped without replacing it.\n`);
      process.exitCode = 1;
    } else {
      process.stderr.write(`${String(e?.stack ?? e).split('\n').map(printable).join('\n')}\n`);
      process.exitCode = 1;
    }
  },
);
