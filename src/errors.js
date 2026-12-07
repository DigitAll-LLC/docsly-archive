/**
 * Every failure the library reports is a DocslyError with one of these codes.
 *
 * AUTH_FAILED deliberately covers both a wrong passphrase and a damaged file: the format cannot
 * tell them apart (SPEC.md §2.4), so neither can we.
 */
export const ErrorCode = Object.freeze({
  NOT_AN_ARCHIVE: 'NOT_AN_ARCHIVE',
  UNSUPPORTED: 'UNSUPPORTED',
  BAD_HEADER: 'BAD_HEADER',
  TRUNCATED: 'TRUNCATED',
  PASSPHRASE_REQUIRED: 'PASSPHRASE_REQUIRED',
  AUTH_FAILED: 'AUTH_FAILED',
  BAD_ZIP: 'BAD_ZIP',
  BAD_DATABASE: 'BAD_DATABASE',
  MISSING_ENTRY: 'MISSING_ENTRY',
});

export class DocslyError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'DocslyError';
    this.code = code;
  }
}

export function fail(code, message, cause) {
  throw new DocslyError(code, message, cause === undefined ? undefined : { cause });
}
