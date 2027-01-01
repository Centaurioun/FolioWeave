import { createHash, timingSafeEqual } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { inspectAuthorityStorage } from '../execution-authority-files.ts';
import {
  inspectExecutionAuthority,
  openExecutionAuthority,
  type ExecutionAuthorityInspection,
} from '../execution-authority-store.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from '../native-approval-key.ts';
import { NativeJobStore } from '../native-job-store.ts';
import {
  CLAIM_JOURNAL_FILENAME,
  CLAIM_WRITER_LOCK_FILENAME,
  isMissingFileError,
} from '../r02/claim-journal-io.ts';
import { streamHashPrivateFileWithIdentity } from '../backup-verifier.ts';
import { APPLICATION_RESTORE_STATE, HASH, MAX_MANIFEST_BYTES } from './backup-contracts.ts';
import {
  exists,
  ownedByCurrentUser,
  readPrivateFile,
  requireAbsolute,
  requirePrivateDirectory,
  syncDirectory,
} from './backup-fs.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';

const RESTORED_APPROVAL_STORE_PATTERN = /^approval-records-restored-.+\.json$/;

const RestoreStateMarkerSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal('folioweave-restore-state-v1'),
  approvalStoreId: z.string().regex(/^[a-f0-9-]{36}$/),
  authorizationResetRequired: z.literal(true),
  restoredAt: z.string().datetime().optional(),
  priorApprovalKeySha256: z.string().regex(HASH).optional(),
  priorAuthorityGeneration: z.string().uuid().optional(),
}).strict();

export interface CompleteRestoreReprovisionOptions {
  readonly authorityRoot?: string;
  readonly approvalStorePath?: string;
  readonly initializeIfMissing?: boolean;
  readonly now?: () => Date;
}

export interface CompleteRestoreReprovisionResult {
  readonly markerRemoved: true;
  readonly approvalStoreId: string;
  readonly authorityRoot: string;
  readonly authorityGeneration: string;
  readonly approvalKeyVerified: true;
  readonly approvalKeySha256: string;
  readonly verifiedAt: string;
}

interface PinnedRestoreMarker {
  readonly markerPath: string;
  readonly approvalStoreId: string;
  readonly restoredAt?: string;
  readonly priorApprovalKeySha256?: string;
  readonly priorAuthorityGeneration?: string;
  readonly markerMtimeMs: number;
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

export async function readAndPinRestoreMarker(dataRoot: string): Promise<PinnedRestoreMarker> {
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
  const stat = await lstat(markerPath);
  const identity = await streamHashPrivateFileWithIdentity(markerPath, MAX_MANIFEST_BYTES, 'restore marker');
  return {
    markerPath,
    approvalStoreId: marker.approvalStoreId,
    restoredAt: marker.restoredAt,
    priorApprovalKeySha256: marker.priorApprovalKeySha256,
    priorAuthorityGeneration: marker.priorAuthorityGeneration,
    markerMtimeMs: stat.mtimeMs,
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

async function assertEmptyRecoveryReceiptsDirectory(authorityRoot: string): Promise<void> {
  const receiptsDir = join(authorityRoot, 'recovery-receipts');
  try {
    await requirePrivateDirectory(receiptsDir, 'execution authority recovery receipts');
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority recovery-receipts directory is unsafe', { cause: error });
  }
  const entries = await readdir(receiptsDir);
  if (entries.length > 0) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority recovery-receipts directory must be empty');
  }
}

function inspectVerifiedAuthority(authorityRoot: string): ExecutionAuthorityInspection {
  try {
    return inspectExecutionAuthority(authorityRoot);
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority verification failed', { cause: error });
  }
}

async function ensureAndVerifyFreshAuthority(params: {
  authorityRoot: string;
  initializeIfMissing: boolean;
  priorAuthorityGeneration?: string;
}): Promise<string> {
  const resolved = requireAbsolute(params.authorityRoot, 'execution authority root');
  const state = inspectAuthorityStorage(resolved);
  if (state === 'absent' && params.initializeIfMissing) {
    await mkdir(resolved, { recursive: false, mode: 0o700 });
    const store = openExecutionAuthority({ dataRoot: resolved, initialize: true });
    store.close();
    await mkdir(join(resolved, 'recovery-receipts'), { recursive: false, mode: 0o700 });
    await syncDirectory(resolved);
  }
  if (inspectAuthorityStorage(resolved) !== 'present') {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: fresh execution authority must be established and verified before removing restore marker');
  }
  const inspection = inspectVerifiedAuthority(resolved);
  if (inspection.totalStateRows > 0) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority database must be empty before removing restore marker', {
      cause: new Error('RESTORED_AUTHORITY_NOT_FRESH'),
    });
  }
  if (params.priorAuthorityGeneration && inspection.generation === params.priorAuthorityGeneration) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority generation matches pre-restore authority');
  }
  await assertEmptyRecoveryReceiptsDirectory(resolved);
  return inspection.generation;
}

function isPrivateRegularOwnedFile(stat: Stats | undefined): boolean {
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  return (stat.mode & 0o077) === 0 && ownedByCurrentUser(stat.uid);
}

async function assertPrivateApprovalKeyFilePresent(dataRoot: string): Promise<Stats> {
  const keyPath = join(dataRoot, 'native-approval-hmac.key');
  const stat = await lstat(keyPath).catch(() => undefined);
  if (!isPrivateRegularOwnedFile(stat) || !stat) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: fresh approval HMAC key file must exist with owner-only permissions');
  }
  return stat;
}

function digestsEqual(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'utf8');
  const right = Buffer.from(rightHex, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function computeLegacyRestoreTimestampMs(marker: PinnedRestoreMarker): number {
  if (!marker.restoredAt) return marker.markerMtimeMs;
  const parsedMs = Date.parse(marker.restoredAt);
  if (Number.isNaN(parsedMs)) return marker.markerMtimeMs;
  return Math.min(marker.markerMtimeMs, parsedMs);
}

async function ensureAndVerifyApprovalKey(params: {
  dataRoot: string;
  initializeIfMissing: boolean;
  marker: PinnedRestoreMarker;
}): Promise<string> {
  const { dataRoot, initializeIfMissing, marker } = params;
  const keyPath = join(dataRoot, 'native-approval-hmac.key');
  if (!(await exists(keyPath)) && initializeIfMissing) {
    await initializeNativeApprovalKey(dataRoot);
  }
  const keyStat = await assertPrivateApprovalKeyFilePresent(dataRoot);
  let loaded: string | undefined;
  try {
    loaded = await loadNativeApprovalKey({ dataRoot, keyFile: keyPath });
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key verification failed', { cause: error });
  }
  if (!loaded) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key material is missing');
  }
  const approvalKeySha256 = createHash('sha256').update(loaded, 'utf8').digest('hex');
  if (marker.priorApprovalKeySha256) {
    if (digestsEqual(approvalKeySha256, marker.priorApprovalKeySha256)) {
      throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key must be rotated after restore');
    }
    return approvalKeySha256;
  }
  const restoreReferenceMs = computeLegacyRestoreTimestampMs(marker);
  if (keyStat.mtimeMs < restoreReferenceMs) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key predates restore marker');
  }
  return approvalKeySha256;
}

function isEmptyApprovalRecordsPayload(parsed: unknown): boolean {
  if (Array.isArray(parsed)) return parsed.length === 0;
  if (!parsed || typeof parsed !== 'object') return false;
  const candidate = parsed as { schemaVersion?: unknown; records?: unknown };
  return candidate.schemaVersion === 1 && Array.isArray(candidate.records) && candidate.records.length === 0;
}

async function assertApprovalStoreFileEmpty(approvalPath: string): Promise<void> {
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

async function collectApprovalStorePaths(dataRoot: string, configuredApprovalPath?: string): Promise<string[]> {
  const candidates = new Set<string>([join(dataRoot, 'approval-records-v1.json')]);
  const rootEntries = await readdir(dataRoot);
  for (const name of rootEntries) {
    if (RESTORED_APPROVAL_STORE_PATTERN.test(name)) {
      candidates.add(join(dataRoot, name));
    }
  }
  const externalRaw = configuredApprovalPath ?? process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
  if (typeof externalRaw === 'string' && externalRaw.trim().length > 0) {
    candidates.add(resolve(externalRaw));
  }
  return [...candidates];
}

async function assertNoCarriedOverApprovalClaims(dataRoot: string): Promise<void> {
  const claimsDir = join(dataRoot, 'approval-claims-v1');
  try {
    await lstat(claimsDir);
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval claims store is unreadable', { cause: error });
  }
  try {
    await requirePrivateDirectory(claimsDir, 'approval claims store');
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval claims directory is unsafe', { cause: error });
  }
  const entries = (await readdir(claimsDir)).sort();
  if (entries.includes(CLAIM_WRITER_LOCK_FILENAME)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval claims writer lock must not carry over');
  }
  if (entries.includes(CLAIM_JOURNAL_FILENAME)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: prior session approval claims journal must not carry over');
  }
  if (entries.length > 0) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: prior session approval claims artifacts must not carry over');
  }
}

async function assertNoCarriedOverAgentProposals(dataRoot: string): Promise<void> {
  const proposalsDir = join(dataRoot, 'agent-proposals-v1');
  if (!(await exists(proposalsDir))) return;
  try {
    await requirePrivateDirectory(proposalsDir, 'agent proposals store');
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: agent proposals directory is unsafe', { cause: error });
  }
  const entries = await readdir(proposalsDir);
  if (entries.length > 0) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: prior agent proposals must not carry over');
  }
}

async function assertNoCarriedOverApprovalGrants(
  dataRoot: string,
  configuredApprovalPath?: string,
): Promise<void> {
  const approvalPaths = await collectApprovalStorePaths(dataRoot, configuredApprovalPath);
  for (const approvalPath of approvalPaths) {
    await assertApprovalStoreFileEmpty(approvalPath);
  }
  await assertNoCarriedOverApprovalClaims(dataRoot);
  await assertNoCarriedOverAgentProposals(dataRoot);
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
 * or approval claim journals/locks remain. Only after all prerequisites pass is
 * the restore marker unlinked.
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
    const authorityGeneration = await ensureAndVerifyFreshAuthority({
      authorityRoot,
      initializeIfMissing,
      priorAuthorityGeneration: marker.priorAuthorityGeneration,
    });
    const approvalKeySha256 = await ensureAndVerifyApprovalKey({
      dataRoot: canonicalDataRoot,
      initializeIfMissing,
      marker,
    });
    await assertNoCarriedOverApprovalGrants(canonicalDataRoot, options.approvalStorePath);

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
      authorityGeneration,
      approvalKeyVerified: true,
      approvalKeySha256,
      verifiedAt: (options.now ?? (() => new Date()))().toISOString(),
    };
  } finally {
    await lease.release();
  }
}
