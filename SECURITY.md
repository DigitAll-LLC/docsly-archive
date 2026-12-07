# How Docsly protects documents, and where the limits are

This describes the Docsly apps for Android and iOS as of version 1.6.0. The archive format is in
[SPEC.md](SPEC.md); this file is about what happens on the phone.

## On the phone

Every document is stored encrypted, and is decrypted only in memory or into a temporary file while it
is being viewed or shared. A file being imported can pass through a temporary unencrypted copy that is
deleted as soon as it is encrypted (on Android, at the next start if the app was stopped mid-import).
Two cases where an unencrypted file waits longer are under Known limits (5 and 6).

**Android.** Everything is encrypted with AES-256-GCM, each piece with its own random IV and its own
tag, under one of two keys:
- an AES-256 key in the Android Keystore (hardware-backed on devices that provide it), which cannot
  be exported. It encrypts images of any size (on import they are reduced to at most 4096 pixels on
  a side), imported PDFs of a known size up to 10 MiB, document, folder and tag names, thumbnails and
  recognised text — each as a single piece;
- a second AES-256 key, 256 random bits generated on first use, for every other file — larger PDFs
  and PDFs whose size is not known in advance, files that are neither images nor PDFs, and every PDF
  the app produces itself (built from pages, merged, or saved from the page editor) — encrypted a
  megabyte at a time. This key is stored on disk only wrapped by the Keystore key, and is held in
  the app's memory while the app runs.
- Since 1.6.0 the app keeps its files out of Android's cloud backup and out of device-to-device
  transfer. Before 1.6.0 a device-to-device transfer on Android 12 or later could copy them to the
  new phone, where they cannot be decrypted, because the Keystore key does not move; documents moved
  that way have to be restored from an archive made on the old phone.

**iOS.**
- The document key is 256 random bits generated on first use and kept in the Keychain as a
  this-device-only item: it never moves to another device, whether by a backup or by a transfer.
- Two keys are derived from it with HKDF-SHA256, one for encryption and one for authentication.
  Documents, names, thumbnails and recognised text are encrypted with AES-256-CBC and authenticated
  with HMAC-SHA256 (encrypt-then-MAC, tag truncated to 128 bits). The tag is checked in constant time
  before anything is decrypted.
- The app's files use the protection class *complete until first user authentication*.

**Both.** The app PIN is stored as a salted PBKDF2-HMAC-SHA256 hash (120 000 iterations) and compared
in constant time. Docsly has no server and no account. Documents leave the phone only when the user
sends them somewhere: sharing a document or opening it in another app hands that app the decrypted
file; a backup or an export is an archive encrypted with the user's passphrase, or, when the user
shares without a password, a file anyone can open ([SPEC.md](SPEC.md) §2.5); a transfer over Wi-Fi
sends such an open archive to another phone inside an encrypted session (below). The app does
send usage events and crash reports through Firebase. Usage events carry no documents and no
names of documents, folders or tags, no search text and no recognised text. A crash report
carries the error, its stack trace and the screen it happened on; an error raised by the system can
quote a file path.

## Moving to a new phone

Because the on-device keys never leave the device, the encrypted files on a phone cannot be read on
another one. Documents move in an archive, in one of two ways:

- **A backup or export archive**, encrypted with a passphrase the user chooses (PBKDF2-HMAC-SHA256,
  600 000 iterations, AES-256-GCM). This repository can read those archives without the app.
- **A transfer over Wi-Fi** between two phones running Docsly, on the same network. The phones agree
  on a secret with ECDH over P-256 — the sender makes a new key pair for every session, and both
  sides add fresh random values — derive one AES-256-GCM key per direction with HKDF-SHA256, and
  both show a 6-digit code derived from the same secret. Nothing about the documents is sent until
  the sender has confirmed that the codes match, and the receiver confirms again before accepting. What
  travels inside the session is an archive without a password ([SPEC.md](SPEC.md) §2.5): the session
  is what protects it on the network, so a person who confirms the code without comparing it gives up
  that protection.

## Known limits

We would rather list these than have someone find them.

1. **The Android Keystore key is not bound to the screen being unlocked.** It works whenever the app
   is running, including while the phone is locked, which is what lets a backup finish after the
   screen turns off. Changing that would mean moving every existing user's data to a new key; it is
   planned work, not done.
2. **On iOS, files are readable from the first unlock after the phone starts until it is switched
   off.** That is the protection class above, which is the iOS default, kept so that a backup running
   when the screen locks is not cut short. Document contents are still encrypted with the app's own key on top of it.
3. **The database is not fully encrypted.** Names are, but the structure is not: which document is in
   which folder, file types, dates, sizes, and whether a row belongs to the second vault. Someone who
   extracts the app's files can therefore see that a second vault exists and how big it is, though
   not what is in it. The second vault protects against being made to unlock the app, not against
   forensic analysis of the phone's storage.
4. **iOS still reads documents written by app versions before mid-July 2026**, which used one key for both
   encryption and authentication. New documents never do; the old ones are read as they are, so that
   updating the app never makes a document unreadable.
5. **Files shared into the app on iOS wait unencrypted until the app takes them in.** The share
   extension does not encrypt: it copies what it receives into the app's shared container under
   numbered names, with the original names in a list beside them, protected by iOS as *complete until
   first user authentication* and excluded from backups. The app encrypts them and deletes the copies
   as soon as it is open and unlocked; a shared Docsly archive goes to the waiting import instead (6).
   A file that cannot be imported is kept, not deleted, until the user retries or deletes it, so that
   a failure never loses what was shared.
6. **An archive waiting to be imported is kept as it arrived.** An archive received over Wi-Fi or
   opened from another app waits in the app's storage until the user imports it or cancels. If it
   was made without a password, it can be read by anyone who extracts the app's files meanwhile. On
   iOS that file is not yet excluded from device backups, so an archive waiting there can end up in
   an iCloud or computer backup; excluding it is planned work, not done.
7. **What is open on screen can be seen.** Encryption protects stored data. It does not protect
   against someone holding the unlocked phone with the app open, or against malware running with
   full control of the device; the auto-lock and the second vault are the answers there.

## Reporting a problem

Write to info@getdocsly.app. Please do not publish a vulnerability before we have had a chance to
fix it; we will reply.
