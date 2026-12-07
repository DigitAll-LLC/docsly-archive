# The `.docsly` archive format

Version 3 (`DOCSP3`). This document describes what Docsly for Android and iOS write when the user
makes a backup or exports to a `.docsly` file, and what a reader needs to get the documents back out.

Everything below describes shipping code. Where the two apps differ, both forms are given and a
reader must accept either.

## 1. Overview

An archive is two layers:

1. **Encryption.** AES-256-GCM in independently authenticated chunks, under a key derived from the
   user's passphrase with PBKDF2-HMAC-SHA256. Nothing else goes into the key: no device secret, no
   account, no server.
2. **Payload.** A ZIP file holding two JSON files that describe the vault, plus the document files
   themselves, decrypted.

All integers are unsigned and big-endian unless stated otherwise.

## 2. Encryption layer

### 2.1 Header

The file starts with a 38-byte header:

| Offset | Size | Field        | Notes                                     |
|-------:|-----:|--------------|-------------------------------------------|
| 0      | 6    | `magic`      | ASCII `DOCSP3` (`44 4F 43 53 50 33`)       |
| 6      | 4    | `iterations` | PBKDF2 iteration count                    |
| 10     | 16   | `salt`       | random, per archive                       |
| 26     | 4    | `chunkSize`  | plaintext bytes per chunk                 |
| 30     | 8    | `baseNonce`  | random, per archive                       |

The header is not authenticated directly. It is bound to the content through the key (`salt`,
`iterations`) and the nonces (`baseNonce`): change any of them and no chunk will authenticate.

A reader must reject, before deriving a key:

- a file shorter than 38 bytes, or with a different magic;
- `iterations` outside `1 ..= 10 000 000`;
- `chunkSize` outside `1 ..= 67 108 864` (64 MiB).

Both bounds exist because the header is read before anything can be verified. The apps currently
write `iterations = 600 000` and `chunkSize = 1 048 576`; readers must use the values in the header,
not these.

### 2.2 Key

```
key = PBKDF2-HMAC-SHA256(password = UTF-8(passphrase), salt, iterations, dkLen = 32)
```

The passphrase is encoded as UTF-8 exactly as entered. No Unicode normalisation is applied, by either
app. The apps require at least 8 UTF-16 code units when creating an archive; a reader should not
enforce that.

### 2.3 Chunks

The rest of the file is a sequence of sealed chunks, numbered from 0:

```
sealed[i] = AES-256-GCM-Encrypt(key, nonce[i], aad[i], plaintext[i])   // ciphertext ‖ 16-byte tag
nonce[i]  = baseNonce ‖ uint32(i)                                       // 12 bytes
aad[i]    = uint32(i) ‖ final[i]                                         // 5 bytes
final[i]  = 0x01 for the last chunk, 0x00 for every other
```

Every chunk except the last carries exactly `chunkSize` bytes of plaintext. The last carries between
0 and `chunkSize` bytes. An empty plaintext is a single final chunk with no ciphertext, only a tag.
A plaintext whose length is a multiple of `chunkSize` ends with a full final chunk; there is no empty
trailer after it.

The index in the AAD fixes each chunk to its position, so chunks cannot be reordered or repeated. The
final flag makes truncation detectable: without it a prefix of an archive cut at a chunk boundary
would itself be a valid, shorter archive.

### 2.4 Reading

Let `body = fileSize − 38` and `sealedSize = chunkSize + 16`.

- `body` must be at least 16.
- The number of chunks is `n = ceil(body / sealedSize)`. Chunk `i` starts at `38 + i × sealedSize`.
  The last one is `body − (n − 1) × sealedSize` bytes long and must be at least 16.
- Chunk `n − 1` is opened with `final = 0x01`, every other chunk with `final = 0x00`.
- The plaintext is `body − 16n` bytes long, and plaintext offset `p` lies in chunk `floor(p / chunkSize)`.

A reader must not release any byte of a chunk before that chunk's tag has been verified. Since every
chunk is verified on its own, a reader may decrypt only the chunks it needs. That is what lets the
payload's ZIP directory, stored at its end, be read without decrypting the whole archive.

A file cut so that its last chunk is shorter than a tag is caught by its length. Everything else — a
wrong passphrase, a modified byte, a reordered chunk, a file cut at a chunk boundary — shows up the
same way, as a failed tag. A reader cannot tell those apart and should not claim to; only once the
last chunk has opened is the passphrase known to be right, and a later failure is damage.

### 2.5 Archives shared without a password

Files the user shares from the app with the password switched off are written in the same format
with `iterations = 1` and the fixed passphrase `docsly-open-archive-v1`. **They are not
confidential.** Anyone with the file can open them, and the format says so in its header. A reader
should try that passphrase when `iterations` is 1 before asking the user for one. The apps never
write a passphrase-protected archive with fewer than 600 000 iterations.

## 3. Older formats

Archives written by app versions from before August 2026. The dates below are those of the changes in
the apps' source, not of releases. A reader may support these formats; this one does, except §3.3.

| Written          | File                                                                   |
|------------------|------------------------------------------------------------------------|
| until 2026-06-14 | a plain ZIP, or the PIN layer (§3.3)                                   |
| from 2026-06-14  | `DOCSK1` around a plain ZIP, or around the PIN layer                   |
| from 2026-07-05  | `DOCSK1` around `DOCSP2`; a passphrase became mandatory                |
| from 2026-08-02  | `DOCSP3` (§2)                                                          |

### 3.1 `DOCSP2`: single-block passphrase layer

```
"DOCSP2" ‖ iterations:4 ‖ salt:16 ‖ nonce:12 ‖ AES-256-GCM(ciphertext ‖ tag:16)
```

Same key derivation as §2.2 and the same iteration bounds as §2.1, no AAD, the whole payload in one
GCM message. It cannot be read as a stream: the tag is at the end. The reader in this repository
holds it whole, as it does a `DOCSK1` file (§3.2), and refuses either above 1 GiB.

### 3.2 `DOCSK1`: application-key wrapper

```
"DOCSK1" ‖ nonce:12 ‖ AES-256-GCM(ciphertext ‖ tag:16)
key = 7d1f6a3c9e08b5d2417af30c6e92b84d05c7e9a1f3b6d80429ac15e7d3f9b602
```

The key is a constant compiled into both apps. **This layer provides no confidentiality.** It only
kept the file from being a plain ZIP. Inside it is `DOCSP2`, the PIN layer, or a plain ZIP. **An
archive that is a plain ZIP, wrapped or not, is not protected at all**: the user chose no PIN, and
anyone with the file can read it.

### 3.3 Not covered

The PIN layer of builds from before 2026-07-05 was different on each platform and is not described
here. A reader recognises a `DOCSK1` file whose content is neither `DOCSP2` nor a ZIP, and reports it as
unsupported; without the wrapper such a file cannot be told from random bytes.

## 4. Payload

The decrypted payload is a ZIP file (PKWARE APPNOTE). Entries use the *stored* or *deflate* method.
Every entry the Android app writes has a data descriptor and the UTF-8 name flag, so its local headers
carry no sizes; a reader must take sizes from the central directory. ZIP64 appears once the archive or
an entry passes 4 GiB, or the archive holds more than 65 535 entries.

### 4.1 Entries

| Entry           | Content                                     |
|-----------------|---------------------------------------------|
| `metadata.json` | summary of the archive (§5)                 |
| `database.json` | the vault's structure (§6)                  |
| `files/…`       | document and page files, decrypted          |
| `thumbnails/…`  | previews, optional; format and size are not fixed |

The iOS app writes every entry under one top-level directory with an arbitrary name
(`<uuid>/database.json`). A reader strips that directory if, and only if, every entry name starts
with the same first path component followed by `/`.

Entry names under `files/` and `thumbnails/` differ between the apps (Android:
`files/doc_<id>_<uuid>`; iOS: `files/doc_<id>`) and carry no meaning. **A reader must find files
only through the references in `database.json`**, never by parsing names.

Several rows may reference the same entry: since 2026-08-02 a page usually refers to the same entry as
its document (§6.4).

A reader must never write out an entry whose name is absolute, contains a `..` component or a
backslash, or is not valid UTF-8. The apps never produce one; this reader refuses the whole archive.

## 5. `metadata.json`

```json
{ "version": 1, "createdAt": 1763740800000, "documentCount": 12, "folderCount": 3,
  "familyMemberCount": 2, "isEncrypted": true }
```

| Key                 | Type    | Meaning                                                        |
|---------------------|---------|----------------------------------------------------------------|
| `version`           | integer | 1; the Android app leaves it out, and absent means 1           |
| `createdAt`         | integer | milliseconds since the Unix epoch                              |
| `documentCount`     | integer | documents selected (may exceed those written, §6.8)            |
| `folderCount`       | integer |                                                                |
| `familyMemberCount` | integer | tags                                                           |
| `isEncrypted`       | boolean |                                                                |
| `partial`           | boolean | the user chose part of the vault; absent means `false`         |
| `withProfiles`      | boolean | `false` when the profile list is deliberately empty; absent means `true` |

`selectedFolderIds`, `includeUnfiled` and `includeInbox` are recognised by the apps but not written.

## 6. `database.json`

One object with six arrays:

```json
{ "profiles": [], "folders": [], "documents": [], "documentPages": [],
  "documentFolders": [], "familyMembers": [] }
```

The Android app leaves out `profiles` whenever the list is empty — every folder export and every
export without profiles — and older archives lack it too. Readers must ignore keys they do not know.

**Absent and `null` mean the same.** The Android app omits a key whose value is the default given
below; the iOS app writes every key, with `null` where there is no value. A reader applies the
default in both cases.

Ids are integers local to the archive. They are not stable across devices or across a restore.

### 6.1 `profiles`

| Key         | Type    | Default |
|-------------|---------|---------|
| `id`        | integer |         |
| `name`      | string  |         |
| `color`     | string  | `""`    |
| `sortOrder` | integer | 0       |
| `createdAt` | integer | 0       |

Profile 0 is the default profile. The profiles an archive holds are those in this list **together
with** every `profileId` that a document, folder or tag carries, whether or not the list names it;
a profile with no entry here simply has no name. The second vault's rows count as profile 0 (§6.6).

### 6.2 `folders`

| Key          | Type            | Default      | Meaning                                    |
|--------------|-----------------|--------------|--------------------------------------------|
| `id`         | integer         |              | ≥ 0                                        |
| `name`       | string          |              |                                            |
| `type`       | string          |              | icon category (§6.7)                       |
| `sortOrder`  | integer         |              |                                            |
| `isLocked`   | boolean         |              | needs the app PIN to open                  |
| `viewMode`   | string          |              | display preference in the app, e.g. `grid` |
| `assignment` | string          | `"personal"` | `""` (none), `personal` or `work`          |
| `createdAt`  | integer         |              | ms since the epoch                         |
| `isDecoy`    | boolean         | false        | belongs to the second vault (§6.6)         |
| `isHidden`   | boolean         | false        | hidden from the folder list in the app     |
| `customIcon` | string or null  | null         |                                            |
| `profileId`  | integer         | 0            |                                            |
| `parentId`   | integer or null | null         | containing folder; null is top level       |

`isLocked` and `isHidden` are presentation settings inside the app. They do not change how a folder's
documents are stored in the archive.

**Folder tree.** A reader must not trust `parentId` as written. The apps resolve it as follows, and a
reader should do the same, so that the tree it shows is the tree a restore would produce:

1. A folder's parent is the folder whose `id` equals its `parentId`, provided that folder exists and
   has the same `isDecoy` and the same `profileId` as written (before §6.6 is applied), and that the
   folder's own `id` occurs only once in the array. When several rows share the parent's id, the last
   of them is the parent. Otherwise the folder is at the top level.
2. Every folder that reaches itself by following parents is moved to the top level. All members of
   a cycle are found first and cleared afterwards, so the order of the array does not matter.

A reader may refuse a tree deeper than it can walk. The reader in this repository refuses folders
nested more than 256 levels deep.

### 6.3 `documents`

| Key                 | Type              | Default | Meaning                                  |
|---------------------|-------------------|---------|------------------------------------------|
| `id`                | integer           |         |                                          |
| `name`              | string            |         | as the user named it; may be empty, usually has no extension |
| `mimeType`          | string            |         | e.g. `application/pdf`, `image/jpeg`     |
| `fileName`          | string            |         | ZIP entry of the document's file         |
| `thumbnailFileName` | string or null    | null    | ZIP entry of its preview                 |
| `memberIds`         | array of integers | `[]`    | tags (§6.5)                              |
| `fileSize`          | integer           |         | bytes                                    |
| `sortOrder`         | integer           |         |                                          |
| `viewMode`          | string            |         |                                          |
| `createdAt`         | integer           |         | ms since the epoch                       |
| `isDecoy`           | boolean           | false   |                                          |
| `isFavorite`        | boolean           | false   |                                          |
| `profileId`         | integer           | 0       |                                          |

Archives made before tags could be multiple carry `familyMemberId` (integer or null) instead of, or
next to, `memberIds`. A reader treats it as one more entry in `memberIds`.

### 6.4 `documentPages` and what a document contains

| Key                 | Type           | Meaning                                |
|---------------------|----------------|----------------------------------------|
| `id`                | integer        |                                        |
| `documentId`        | integer        |                                        |
| `pageIndex`         | integer        | position, from 0                       |
| `fileName`          | string         | ZIP entry                              |
| `thumbnailFileName` | string or null |                                        |
| `fileSize`          | integer        |                                        |

A document with no page rows consists of its own `fileName`. A document with page rows consists of
those pages in ascending `pageIndex`; its own `fileName` normally refers to page 0's entry and adds
nothing. Outside the one decision below, the apps do not define an order between two pages with the
same `pageIndex`; a reader should order them by `id`.

One exception: when no page refers to the document's own `fileName`, that file may come first, before
the pages. Archives written before 2026-08-02 stored a document's file and one of its pages — normally
the first — as two entries with the same bytes and different names; there the document's file repeats
that page and adds nothing. Anywhere else it is a page of its own.

The apps decide this by comparing the document's file with its **first page only** — the lowest
`pageIndex`, then the lowest `id` — **byte for byte**. If the two are identical, that page is the
document's file. Otherwise, if the archive has the document's file, the apps restore it as an extra
page 0, ahead of all the pages: on every unlock they put a file that no page holds back as page 0.

A reader may decide it another way. The reader in this repository decompresses nothing to decide: it
puts the document's file first only if the archive has it and **no page's entry, at any position, has
the same CRC-32 and uncompressed size** (both are in the ZIP's central directory). When a page refers
to the document's file by name, as in the archives written since 2026-08-02, neither rule puts it
first, and on most older archives they agree too. They differ in these cases:
- an archive in which the document's file repeats a page other than the first — as Android wrote
  before 2026-08-02 for a document whose pages had been reordered: the apps show that page twice
  where this reader shows it once;
- an archive made by other means in which two different files share a checksum and a size: this
  reader then leaves the document's file out.

Pages are images: photographs and scans. A PDF is one document with no page rows; its pages are inside
the PDF.

### 6.5 `documentFolders` and `familyMembers`

`documentFolders` links documents to folders, many to many:

| Key          | Type    | Meaning                                         |
|--------------|---------|-------------------------------------------------|
| `documentId` | integer |                                                 |
| `folderId`   | integer | a folder `id`, or `−1` (no folder), or `−2` (Inbox) |
| `sortOrder`  | integer | position within that folder                     |

A document may be in several folders at once. A document with no link, or with only a `−1` link, is
not in any folder. `−2` is the Inbox: files received from other apps and not yet sorted. The Inbox
belongs to a vault, not to a profile: the app shows it in every profile.

`familyMembers` are the user's tags (the name comes from the app's first use for them, family
members):

| Key         | Type    | Default |
|-------------|---------|---------|
| `id`        | integer |         |
| `name`      | string  |         |
| `color`     | string  |         |
| `sortOrder` | integer |         |
| `createdAt` | integer |         |
| `isDecoy`   | boolean | false   |
| `profileId` | integer | 0       |

### 6.6 The second vault

Docsly has a second vault, opened with a second PIN. Its rows carry `isDecoy = true`. A backup
includes it only when the user turns that on for that backup, and a reader should keep the two
vaults apart, as the app does. Rows of the second vault use profile 0 whatever `profileId` says.

### 6.7 Folder types

`custom`, `identity`, `finance`, `medicine`, `vehicles`, `real_estate`, `travel`, `education`,
`insurance`, `work`, `photo`, `inbox`. Older archives may contain `personal` (read as `identity`) and
`banking` or `deals` (both read as `finance`). Any other value is `custom`.

### 6.8 Files that could not be read

When the app cannot read a stored file while making the archive, it leaves out that file's entry and
its own row in `documents` or `documentPages`, but not the rows that refer to it. A document left out
this way can still have `documentFolders` rows and the rows of pages that were read, all naming a
`documentId` that is not in `documents`. **A reader must ignore rows whose `documentId` is not in
`documents`.** `metadata.json` still counts what was selected, so `documentCount` can exceed the
number of `documents`. A reader must also handle a reference to a missing entry, as it would any
damaged file.

## 7. Test vectors

Plaintext `Docsly` (6 bytes), `iterations = 1000`, `chunkSize = 4`, `salt = 00 01 02 … 0f`,
`baseNonce = a0 a1 … a7`:

Passphrase `vector-pass`:

```
444f43535033000003e8000102030405060708090a0b0c0d0e0f00000004a0a1a2a3a4a5a6a7
46c8a3967cbff312ec204cd1b82c2b0961a2d27da0b02e418d94e5f8e4b2ad36af9d2fffffcf
```

Passphrase `пароль-🔐`:

```
444f43535033000003e8000102030405060708090a0b0c0d0e0f00000004a0a1a2a3a4a5a6a7
85802055c8abb0ccc868f38cf3a519f820a87bca83b0674bfb837e64a6caf1543742c5d73ae4
```

Both apps check their writers against these bytes in their own test suites.
