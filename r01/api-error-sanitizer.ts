const DOMAIN_ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]{2,80}$/;
const PREFIXED_DOMAIN_CODE_PATTERN = /^([A-Z][A-Z0-9_]{2,80})(?::|\s+\([A-Z0-9_]+\):)/;
const POSIX_ERRNO_CODE_PATTERN =
  /^E(?:ACCES|AGAIN|BADF|BUSY|CONNABORTED|CONNREFUSED|CONNRESET|EXIST|FAULT|FBIG|HOSTUNREACH|INTR|INVAL|IO|ISDIR|LOOP|MFILE|NAMETOOLONG|NETDOWN|NETUNREACH|NFILE|NOENT|NOMEM|NOSPC|NOTDIR|NOTEMPTY|NOTFOUND|PERM|PIPE|ROFS|TIMEDOUT|TXTBSY)$/;
const FILESYSTEM_PATH_PATTERN =
  /(?:\/(?:Users|home|var|tmp|private|etc|proc|dev)\/|[A-Za-z]:\\|\\\\[^\s\\]+\\|file:\/\/)/i;
const POSIX_ERRNO_PREFIX_PATTERN = /^E[A-Z]{2,15}:\s/;

function hasErrnoShape(error: Record<string, unknown>): boolean {
  if (typeof error.syscall === 'string') return true;
  if (typeof error.path === 'string') return true;
  if (typeof error.dest === 'string') return true;
  return false;
}

function isErrnoLikeError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as Record<string, unknown>;
  if (hasErrnoShape(record)) return true;
  if (typeof record.code !== 'string') return false;
  return POSIX_ERRNO_CODE_PATTERN.test(record.code) || record.code.startsWith('ERR_FS_');
}

function extractRawErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  return '';
}

function containsUnsafePathOrErrno(message: string): boolean {
  if (FILESYSTEM_PATH_PATTERN.test(message)) return true;
  return POSIX_ERRNO_PREFIX_PATTERN.test(message);
}

function extractExplicitDomainCode(message: string): string | null {
  const trimmed = message.trim();
  if (DOMAIN_ERROR_CODE_PATTERN.test(trimmed)) {
    return POSIX_ERRNO_CODE_PATTERN.test(trimmed) ? null : trimmed;
  }
  const prefixed = PREFIXED_DOMAIN_CODE_PATTERN.exec(trimmed);
  if (!prefixed) return null;
  return POSIX_ERRNO_CODE_PATTERN.test(prefixed[1]) ? null : trimmed;
}

function logUnexpectedApiError(fallbackCode: string, error: unknown): void {
  console.error(`[FolioWeave API] Sanitized internal error (${fallbackCode}):`, error);
}

export function sanitizeApiErrorMessage(error: unknown, fallbackCode: string): string {
  if (isErrnoLikeError(error)) {
    logUnexpectedApiError(fallbackCode, error);
    return fallbackCode;
  }
  const rawMessage = extractRawErrorMessage(error);
  if (containsUnsafePathOrErrno(rawMessage)) {
    logUnexpectedApiError(fallbackCode, error);
    return fallbackCode;
  }
  const domainCode = extractExplicitDomainCode(rawMessage);
  if (domainCode) return domainCode;
  logUnexpectedApiError(fallbackCode, error);
  return fallbackCode;
}
