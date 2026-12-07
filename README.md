# docsly-archive

Opens Docsly backups and `.docsly` exports without the Docsly app: in a browser, or from the command
line. All it needs is the file and its passphrase.

- [`SPEC.md`](SPEC.md) describes the archive format.
- `src/` is a reader of that format, in plain JavaScript with no dependencies. It uses only what
  browsers and Node.js provide: Web Crypto for decryption, `DecompressionStream` for ZIP.
- `web/` is a page that opens an archive in the browser. Its Content Security Policy allows no
  requests other than loading the page itself.
- `cli/` is the same reader as a command.
- [`SECURITY.md`](SECURITY.md) describes how the apps protect documents on the phone, and the limits.

## Why it exists

Docsly keeps documents on the phone and has no server. To move or keep a copy of the whole vault, the
user makes an archive, encrypted with a passphrase they choose. With this repository anyone can check
two things about that archive themselves:

1. The documents can be taken out of the archive with the passphrase alone, without the app.
2. The archive is sealed by the passphrase and nothing else. The key is derived from the passphrase
   and a random salt stored in the file; decrypting your own archive with code you can read, on your
   own machine, shows that there is no second key.

It says nothing about how the app stores documents on the phone. That uses other keys, kept on the
device; see [`SECURITY.md`](SECURITY.md).

## Browser

Open `web/index.html` from a web server (browsers do not run modules or Web Crypto from `file://`):

```
python3 -m http.server --bind 127.0.0.1 8000
```

then go to <http://127.0.0.1:8000/web/>. Choose the file, enter the passphrase, then view files,
download them one by one, or download everything as a ZIP laid out in folders.

The page needs Web Crypto and `DecompressionStream` with raw deflate, which browsers have offered
since 2023 (Chrome 103, Firefox 113, Safari 16.4). Where the browser can save a file as it is written
(Chrome, Edge), "Download all" streams to disk; elsewhere the ZIP is assembled in memory first, which
limits it to what the browser can hold.

The page has no automated tests. It was checked by driving Chrome through the DevTools protocol on the
archives in `test/fixtures` and on damaged ones.

## Command line

Node.js 20.12 or later; nothing to install.

```
node cli/docsly.js backup.docsly                  # list the contents
node cli/docsly.js backup.docsly -o Documents     # extract into folders
node cli/docsly.js backup.docsly --zip docs.zip   # the same, as one ZIP file
node cli/docsly.js backup.docsly --raw payload.zip
```

The passphrase is asked for on the terminal and not echoed. To pass it from a script, use
`--passphrase-stdin` and send it on the first line of standard input.

Nothing that already exists is replaced: `-o` needs an empty or new directory, and every file is
created new. If a part of the archive turns out to be damaged, extraction stops and the file being
written is removed. If the process itself is killed, the file it was writing stays, cut short. If the
file system treats two names as the same in a way the layout did not foresee, extraction stops at the
second rather than replacing the first.

Exit status: 0 success, 1 the archive could not be read or written out, 2 wrong usage, 3 finished but
some documents' files were not in the archive (each is named on standard error).

## Output layout

One directory per folder, nested as in the app. A document that is in several folders is written
into each of them. A document of several pages, such as a scan, becomes a directory of numbered
pages. Documents in no folder are at the top; received files waiting to be sorted are under `Inbox`.
If the archive holds more than one profile, each gets a directory; if it holds both vaults, they are
kept in separate directories.

Names are made safe for Windows, macOS and Linux, and names that a case-insensitive file system would
take for one get a number. Extensions come from each file's contents, or from its recorded type when
the contents are not recognised.

## Things to know

- **Files shared without a password.** The app can share documents as a `.docsly` file without a
  password. Such a file is sealed with a fixed, published passphrase (SPEC.md §2.5), so anyone with
  the file can open it, here or in the app. The page and the command say so when they open one.
- **Archives from before July 2026** may have no protection at all: until a passphrase became
  mandatory on 2026-07-05, a backup made without a PIN was a plain ZIP, sometimes inside a layer
  whose key was built into the app and is published in SPEC.md §3.2. This reader opens them and says
  so. Archives made with a passphrase are protected by it.
- **Archives protected by a PIN before 2026-07-05** used a layer that differed between the apps and are
  not supported.

## Tests

```
npm test
```

The tests decrypt the test vectors that both apps check their own writers against, open archives
written by the apps, and check that every kind of damage (a changed byte, swapped or missing chunks,
a cut file, an extended file) is refused.
