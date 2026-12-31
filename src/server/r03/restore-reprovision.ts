import type { Stats } from 'node:fs';
import { lstat, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { inspectAuthorityStorage } from '../execution-authority-files.ts';
import { openExecutionAuthority } from '../execution-authority-store.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from '../native-approval-key.ts';
import { NativeJobStore } from '../native-job-store.ts';
import { CLAIM_JOURNAL_FILENAME, CLAIM_WRITER_LOCK_FILENAME, isMissingFileError } from '../r02/claim-journal-io.ts';
import { streamHashPrivateFileWithIdentity } from '../backup-verifier.ts';
import { APPLICATION_RESTORE_STATE, MAX_MANIFEST_BYTES } from './backup-contracts.ts';
import {
  exists,
  ownedByCurrentUser,
  readPrivateFile,
  requireAbsolute,
  requirePrivateDirectory,
  syncDirectory,
} from './backup-fs.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';

const RestoreStateMarkerSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal('folioweave-restore-state-v1'),
  approvalStoreId: z.string().regex(/^[a-f0-9-]{36}$/),
  authorizationResetRequired: z.literal(true),
}).strict();

export interface CompleteRestoreReprovisionOptions {
  readonly authorityRoot?: string;
  readonly initializeIfMissing?: boolean;
  readonly now?: () => Date;
}

export interface CompleteRestoreReprovisionResult {
  readonly markerRemoved: true;
  readonly approvalStoreId: string;
  readonly authorityRoot: string;
  readonly approvalKeyVerified: true;
  readonly verifiedAt: string;
}

interface PinnedRestoreMarker {
  readonly markerPath: string;
  readonly approvalStoreId: string;
  readonly dev: number;
  readonly ino: number;
  readonly sizeBytes: number;
  readonly sha256: string;
}

function parseRestoreStateMarker(bytes: Buffer): z.infer<typeof RestoreStateMarkerSchema> {
  try {
    return RestoreStateMarkerSchema.parse(JSON.parse(bytes.toString('utf8')));
  } catch {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: restored application authorization marker is invalid');
  }
}

async function readAndPinRestoreMarker(dataRoot: string): Promise<PinnedRestoreMarker> {
  const markerPath = join(dataRoot, APPLICATION_RESTORE_STATE);
  let bytes: Buffer;
  try {
    bytes = await readPrivateFile(markerPath, MAX_MANIFEST_BYTES, 'restore marker');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Restore marker is absent; nothing to reprovision');
    }
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: restore marker is unsafe or unreadable', { cause: error });
  }
  const marker = parseRestoreStateMarker(bytes);
  const identity = await streamHashPrivateFileWithIdentity(markerPath, MAX_MANIFEST_BYTES, 'restore marker');
  return {
    markerPath,
    approvalStoreId: marker.approvalStoreId,
    dev: identity.dev,
    ino: identity.ino,
    sizeBytes: identity.sizeBytes,
    sha256: identity.sha256,
  };
}

async function assertCleanNativeJobRecovery(dataRoot: string): Promise<void> {
  const jobsRoot = join(dataRoot, 'native-jobs-v1');
  if (!(await exists(jobsRoot))) return;
  await requirePrivateDirectory(jobsRoot, 'native jobs store');
  const jobStore = new NativeJobStore(jobsRoot);
  await jobStore.load();
  const jobs = await jobStore.list();
  if (jobs.some((job) => job.state === 'running' || job.state === 'unknown-outcome')) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: native jobs store contains unresolved running or unknown work');
  }
}

async function ensureAndVerifyFreshAuthority(
  authorityRoot: string,
  initializeIfMissing: boolean,
): Promise<void> {
  const resolved = requireAbsolute(authorityRoot, 'execution authority root');
  const state = inspectAuthorityStorage(resolved);
  if (state === 'absent' && initializeIfMissing) {
    await mkdir(resolved, { recursive: false, mode: 0o700 });
    const store = openExecutionAuthority({ dataRoot: resolved, initialize: true });
    store.close();
    await mkdir(join(resolved, 'recovery-receipts'), { recursive: false, mode: 0o700 });
    await syncDirectory(resolved);
  }
  if (inspectAuthorityStorage(resolved) !== 'present') {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: fresh execution authority must be established and verified before removing restore marker');
  }
  try {
    const store = openExecutionAuthority({ dataRoot: resolved });
    store.close();
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority verification failed', { cause: error });
  }
}

function isPrivateRegularOwnedFile(stat: Stats | undefined): boolean {
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  return (stat.mode & 0o077) === 0 && ownedByCurrentUser(stat.uid);
}

async function assertPrivateApprovalKeyFilePresent(dataRoot: string): Promise<void> {
  const keyPath = join(dataRoot, 'native-approval-hmac.key');
  const stat = await lstat(keyPath).catch(() => undefined);
  if (!isPrivateRegularOwnedFile(stat)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: fresh approval HMAC key file must exist with owner-only permissions');
  }
}

async function ensureAndVerifyApprovalKey(
  dataRoot: string,
  initializeIfMissing: boolean,
): Promise<void> {
  const keyPath = join(dataRoot, 'native-approval-hmac.key');
  if (!(await exists(keyPath)) && initializeIfMissing) {
    await initializeNativeApprovalKey(dataRoot);
  }
  await assertPrivateApprovalKeyFilePresent(dataRoot);
  let loaded: string | undefined;
  try {
    loaded = await loadNativeApprovalKey({ dataRoot, keyFile: keyPath });
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key verification failed', { cause: error });
  }
  if (!loaded) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key material is missing');
  }
}

function isEmptyApprovalRecordsPayload(parsed: unknown): boolean {
  if (Array.isArray(parsed)) return parsed.length === 0;
  if (!parsed || typeof parsed !== 'object') return false;
  const candidate = parsed as { schemaVersion?: unknown; records?: unknown };
  return candidate.schemaVersion === 1 && Array.isArray(candidate.records) && candidate.records.length === 0;
}

async function assertNoCarriedOverApprovalGrants(dataRoot: string): Promise<void> {
  const approvalPath = join(dataRoot, 'approval-records-v1.json');
  if (!(await exists(approvalPath))) return;
  let bytes: Buffer;
  try {
    bytes = await readPrivateFile(approvalPath, MAX_MANIFEST_BYTES, 'approval records store');
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval records file is unsafe', { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval records file is invalid');
  }
  if (!isEmptyApprovalRecordsPayload(parsed)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: prior session approval grants must not carry over');
  }
}

function isPrivateOwnedDirectoryStat(stat: Stats): boolean {
  if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
  if ((stat.mode & 0o077) !== 0) return false;
  return ownedByCurrentUser(stat.uid);
}

async function assertNoCarriedOverApprovalClaims(dataRoot: string): Promise<void> {
  const claimsRoot = join(dataRoot, 'approval-claims-v1');
  let rootStat: Stats;
  try {
    rootStat = await lstat(claimsRoot);
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval-claims-v1 directory is unreadable', { cause: error });
  }
  if (!isPrivateOwnedDirectoryStat(rootStat)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval-claims-v1 directory is unsafe');
  }
  const lockStat = await lstat(join(claimsRoot, CLAIM_WRITER_LOCK_FILENAME)).catch((error: unknown) => {
    if (isMissingFileError(error)) return undefined;
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval-claims-v1 writer lock is unreadable', { cause: error });
  });
  if (lockStat) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval-claims-v1 writer lock must not be present');
  }
  const journalPath = join(claimsRoot, CLAIM_JOURNAL_FILENAME);
  if (!(await exists(journalPath))) return;
  let bytes: Buffer;
  try {
    bytes = await readPrivateFile(journalPath, MAX_MANIFEST_BYTES, 'approval claims journal');
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval-claims.journal is unsafe', { cause: error });
  }
  if (bytes.length > 0) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: carried-over approval claims must not remain before removing restore marker');
  }
}

function matchesPinnedMarker(
  rechecked: { dev: number; ino: number; sizeBytes: number; sha256: string },
  marker: PinnedRestoreMarker,
): boolean {
  if (rechecked.dev !== marker.dev || rechecked.ino !== marker.ino) return false;
  return rechecked.sizeBytes === marker.sizeBytes && rechecked.sha256 === marker.sha256;
}

/**
 * Enforces `FW-BACKUP-FINDING-REPROVISION-004`:
 * Keeps the server stopped (via exclusive offline lease) and preserves
 * `application-restore-state-v1.json` until fresh execution authority and
 * approval HMAC key material are established and verified, and no prior grants
 * remain. Only after all prerequisites pass is the restore marker unlinked.
 */
export async function completeRestoreReprovision(
  dataRoot: string,
  options: CompleteRestoreReprovisionOptions = {},
): Promise<CompleteRestoreReprovisionResult> {
  const canonicalDataRoot = await requirePrivateDirectory(dataRoot, 'restored data root');
  const lease = await acquireLocalDataLease(canonicalDataRoot, { adjustRootPermissions: false });
  try {
    const marker = await readAndPinRestoreMarker(canonicalDataRoot);
    await assertCleanNativeJobRecovery(canonicalDataRoot);

    const authorityRoot = options.authorityRoot ?? join(canonicalDataRoot, 'execution-authority-v1');
    const initializeIfMissing = options.initializeIfMissing ?? false;
    await ensureAndVerifyFreshAuthority(authorityRoot, initializeIfMissing);
    await ensureAndVerifyApprovalKey(canonicalDataRoot, initializeIfMissing);
    await assertNoCarriedOverApprovalGrants(canonicalDataRoot);
    await assertNoCarriedOverApprovalClaims(canonicalDataRoot);

    const rechecked = await streamHashPrivateFileWithIdentity(marker.markerPath, MAX_MANIFEST_BYTES, 'restore marker');
    if (!matchesPinnedMarker(rechecked, marker)) {
      throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: restore marker changed during reprovision verification');
    }

    await unlink(marker.markerPath);
    await syncDirectory(canonicalDataRoot);
    return {
      markerRemoved: true,
      approvalStoreId: marker.approvalStoreId,
      authorityRoot,
      approvalKeyVerified: true,
      verifiedAt: (options.now ?? (() => new Date()))().toISOString(),
    };
  } finally {
    await lease.release();
  }
}
