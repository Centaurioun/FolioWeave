import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';
const RESTORE_MARKER_REQUIRED_KEYS = ['approvalStoreId', 'authorizationResetRequired', 'format', 'schemaVersion'] as const;
const RESTORE_MARKER_ALLOWED_KEYS = new Set<string>([
  ...RESTORE_MARKER_REQUIRED_KEYS,
  'restoredAt',
  'priorApprovalKeySha256',
  'priorAuthorityGeneration',
]);
const RESTORE_MARKER_UUID_PATTERN = /^[a-f0-9-]{36}$/;
const RESTORE_MARKER_STRICT_UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const RESTORE_MARKER_SHA256_PATTERN = /^[a-f0-9]{64}$/;
const RESTORE_MARKER_DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export const RESTORE_REPROVISION_REQUIRED_MESSAGE =
  'RESTORE_REPROVISION_REQUIRED: Restored data root is quarantined pending offline reprovisioning. ' +
  'Start with readOnly: true to inspect restored projects and jobs, or run ' +
  '`tools/local-backup.ts reprovision-restored <data-root> [--init-missing]` while the server is stopped.';

export type RestoreQuarantineErrorCode = 'RESTORE_REPROVISION_REQUIRED' | 'RESTORE_MARKER_INVALID';

export class RestoreQuarantineError extends Error {
  readonly code: RestoreQuarantineErrorCode;

  constructor(code: RestoreQuarantineErrorCode, message: string) {
    super(message);
    this.name = 'RestoreQuarantineError';
    this.code = code;
  }
}

export function isRestoreQuarantineError(error: unknown): error is RestoreQuarantineError {
  return error instanceof RestoreQuarantineError;
}

export type RestoreQuarantineState =
  | { readonly quarantined: false }
  | { readonly quarantined: true; readonly approvalStoreId: string };

function assertRestoreMarkerSafe(restoreMarker: string): void {
  const metadata = lstatSync(restoreMarker);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new RestoreQuarantineError('RESTORE_MARKER_INVALID', 'Restored application authorization marker is unsafe');
  }
  if (metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0) {
    throw new RestoreQuarantineError('RESTORE_MARKER_INVALID', 'Restored application authorization marker is unsafe');
  }
  if (typeof process.getuid === 'function' && metadata.uid !== process.getuid()) {
    throw new RestoreQuarantineError('RESTORE_MARKER_INVALID', 'Restored application authorization marker is unsafe');
  }
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  return !Array.isArray(value);
}

function hasAllowedRestoreMarkerKeys(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  for (const required of RESTORE_MARKER_REQUIRED_KEYS) {
    if (!Object.hasOwn(value, required)) return false;
  }
  return keys.every((key) => RESTORE_MARKER_ALLOWED_KEYS.has(key));
}

function isValidIsoTimestamp(value: unknown): boolean {
  if (typeof value !== 'string' || !RESTORE_MARKER_DATETIME_PATTERN.test(value)) return false;
  return !Number.isNaN(Date.parse(value));
}

function isMatchingOptionalString(
  value: Record<string, unknown>,
  key: string,
  pattern: RegExp,
): boolean {
  if (!Object.hasOwn(value, key)) return true;
  const field = value[key];
  return typeof field === 'string' && pattern.test(field);
}

function hasValidOptionalMarkerFields(value: Record<string, unknown>): boolean {
  if (Object.hasOwn(value, 'restoredAt') && !isValidIsoTimestamp(value.restoredAt)) return false;
  if (!isMatchingOptionalString(value, 'priorApprovalKeySha256', RESTORE_MARKER_SHA256_PATTERN)) return false;
  return isMatchingOptionalString(value, 'priorAuthorityGeneration', RESTORE_MARKER_STRICT_UUID_PATTERN);
}

function isRestoreMarkerShapeValid(value: Record<string, unknown>): boolean {
  if (!hasAllowedRestoreMarkerKeys(value)) return false;
  if (value.schemaVersion !== 1 || value.format !== 'folioweave-restore-state-v1') return false;
  if (value.authorizationResetRequired !== true) return false;
  if (typeof value.approvalStoreId !== 'string' || !RESTORE_MARKER_UUID_PATTERN.test(value.approvalStoreId)) {
    return false;
  }
  return hasValidOptionalMarkerFields(value);
}

function validateRestoreMarkerPayload(parsed: unknown): string {
  if (!isPlainObjectRecord(parsed) || !isRestoreMarkerShapeValid(parsed)) {
    throw new RestoreQuarantineError('RESTORE_MARKER_INVALID', 'Restored application authorization marker is invalid');
  }
  return parsed.approvalStoreId as string;
}

function readValidatedRestoreMarker(restoreMarker: string): string | null {
  try {
    assertRestoreMarkerSafe(restoreMarker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(restoreMarker, 'utf8'));
  } catch {
    throw new RestoreQuarantineError('RESTORE_MARKER_INVALID', 'Restored application authorization marker is corrupt');
  }
  return validateRestoreMarkerPayload(parsed);
}

export function inspectRestoreQuarantineMarker(dataRoot: string): RestoreQuarantineState {
  const root = path.resolve(dataRoot);
  const restoredId = readValidatedRestoreMarker(path.join(root, APPLICATION_RESTORE_STATE));
  if (restoredId) {
    return { quarantined: true, approvalStoreId: restoredId };
  }
  return { quarantined: false };
}

export function assertNotRestoreQuarantined(dataRoot: string): void {
  if (inspectRestoreQuarantineMarker(dataRoot).quarantined) {
    throw new RestoreQuarantineError('RESTORE_REPROVISION_REQUIRED', RESTORE_REPROVISION_REQUIRED_MESSAGE);
  }
}
