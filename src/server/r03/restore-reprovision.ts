import { createHash, timingSafeEqual } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { inspectAuthorityStorage } from '../execution-authority-files.ts';
import { openExecutionAuthority } from '../execution-authority-store.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from '../native-approval-key.ts';
import { NativeJobStore } from '../native-job-store.ts';
import { streamHashPrivateFileWithIdentity } from '../backup-verifier.ts';
import { CLAIM_JOURNAL_FILENAME } from '../r02/claim-journal-io.ts';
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

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const RESTORED_APPROVAL_STORE_PATTERN = /^approval-records-restored-.+\.json$/;

export interface CompleteRestoreReprovisionOptions {
  readonly authorityRoot?: string;
  readonly approvalStorePath?: string;
  readonly previousKeySha256?: string;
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
  readonly mtimeNs: bigint;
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
  const identity = await streamHashPrivateFileWithIdentity(markerPath, MAX_MANIFEST_BYTES, 'restore marker');
  const markerStat = await lstat(markerPath, { bigint: true });
  if (
    markerStat.isSymbolicLink() ||
    !markerStat.isFile() ||
    markerStat.dev !== BigInt(identity.dev) ||
    markerStat.ino !== BigInt(identity.ino)
  ) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: restore marker changed during pinning');
  }
  return {
    markerPath,
    approvalStoreId: marker.approvalStoreId,
    dev: identity.dev,
    ino: identity.ino,
    sizeBytes: identity.sizeBytes,
    sha256: identity.sha256,
    mtimeNs: markerStat.mtimeNs,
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
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority recovery-receipts directory is unsafe or missing', {
      cause: error,
    });
  }
  const entries = await readdir(receiptsDir);
  if (entries.length > 0) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority recovery-receipts directory is not empty');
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
  let emptiness: { empty: boolean; nonEmptyTables: string[] };
  try {
    const store = openExecutionAuthority({ dataRoot: resolved });
    try {
      emptiness = store.inspectEmptyState();
    } finally {
      store.close();
    }
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: execution authority verification failed', { cause: error });
  }
  if (!emptiness.empty) {
    throw new Error(
      `PREMATURE_RESTORE_MARKER_REMOVAL: execution authority contains prior state in ${emptiness.nonEmptyTables.join(', ')}`,
    );
  }
  await assertEmptyRecoveryReceiptsDirectory(resolved);
}

function isPrivateRegularOwnedFile(stat: BigIntStats | undefined): stat is BigIntStats {
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  if (stat.nlink !== 1n) return false;
  return (stat.mode & 0o077n) === 0n && ownedByCurrentUser(Number(stat.uid));
}

function normalizePreviousKeySha256(previousKeySha256: string | undefined): string | undefined {
  if (previousKeySha256 === undefined) return undefined;
  const normalized = previousKeySha256.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(normalized)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: previousKeySha256 must be a 64-character hex SHA-256 digest');
  }
  return normalized;
}

function stringsEqualConstantTime(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8');
  const rightBuf = Buffer.from(right, 'utf8');
  return leftBuf.length === rightBuf.length && timingSafeEqual(leftBuf, rightBuf);
}

async function assertPrivateApprovalKeyFilePresent(dataRoot: string): Promise<BigIntStats> {
  const keyPath = join(dataRoot, 'native-approval-hmac.key');
  const stat = await lstat(keyPath, { bigint: true }).catch(() => undefined);
  if (!isPrivateRegularOwnedFile(stat)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: fresh approval HMAC key file must exist with owner-only permissions');
  }
  return stat;
}

async function maybeInitializeApprovalKey(
  dataRoot: string,
  keyPath: string,
  initializeIfMissing: boolean,
): Promise<boolean> {
  if (!initializeIfMissing || (await exists(keyPath))) return false;
  try {
    await initializeNativeApprovalKey(dataRoot);
    return true;
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key initialization failed', { cause: error });
  }
}

async function loadApprovalKeyOrThrow(
  dataRoot: string,
  keyFile: string,
  verificationErrorMessage: string,
  missingErrorMessage: string,
): Promise<string> {
  let loaded: string | undefined;
  try {
    loaded = await loadNativeApprovalKey({ dataRoot, keyFile });
  } catch (error) {
    throw new Error(verificationErrorMessage, { cause: error });
  }
  if (!loaded) {
    throw new Error(missingErrorMessage);
  }
  return loaded;
}

async function verifyExternalApprovalKeyMatch(
  dataRoot: string,
  envKeyFile: string | undefined,
  loaded: string,
): Promise<void> {
  if (!envKeyFile) return;
  const externalLoaded = await loadApprovalKeyOrThrow(
    dataRoot,
    envKeyFile,
    'PREMATURE_RESTORE_MARKER_REMOVAL: external approval HMAC key file verification failed',
    'PREMATURE_RESTORE_MARKER_REMOVAL: external approval HMAC key file conflicts with data root key',
  );
  if (!stringsEqualConstantTime(loaded, externalLoaded)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: external approval HMAC key file conflicts with data root key');
  }
}

function assertApprovalKeyRotated(loaded: string, normalizedPreviousHash: string | undefined): void {
  if (!normalizedPreviousHash) return;
  const loadedDigest = createHash('sha256').update(loaded, 'utf8').digest();
  const previousDigest = Buffer.from(normalizedPreviousHash, 'hex');
  if (loadedDigest.length === previousDigest.length && timingSafeEqual(loadedDigest, previousDigest)) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key matches previousKeySha256 and was not rotated');
  }
}

async function ensureAndVerifyApprovalKey(
  dataRoot: string,
  marker: PinnedRestoreMarker,
  initializeIfMissing: boolean,
  previousKeySha256?: string,
): Promise<void> {
  const normalizedPreviousHash = normalizePreviousKeySha256(previousKeySha256);
  const envKey = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY;
  const envKeyFile = process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE;
  if ((envKey || envKeyFile) && !normalizedPreviousHash) {
    throw new Error(
      'PREMATURE_RESTORE_MARKER_REMOVAL: external approval HMAC key override requires explicit rotation verification via previousKeySha256',
    );
  }

  const keyPath = join(dataRoot, 'native-approval-hmac.key');
  const newlyInitialized = await maybeInitializeApprovalKey(dataRoot, keyPath, initializeIfMissing);

  const keyStat = await assertPrivateApprovalKeyFilePresent(dataRoot);
  if (!newlyInitialized && keyStat.mtimeNs <= marker.mtimeNs) {
    throw new Error(
      'PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key predates or matches restore marker and must be rotated',
    );
  }

  const loaded = await loadApprovalKeyOrThrow(
    dataRoot,
    keyPath,
    'PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key verification failed',
    'PREMATURE_RESTORE_MARKER_REMOVAL: approval HMAC key material is missing',
  );
  await verifyExternalApprovalKeyMatch(dataRoot, envKeyFile, loaded);
  assertApprovalKeyRotated(loaded, normalizedPreviousHash);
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

function resolveEnvApprovalStorePath(): string | undefined {
  const envApprovalStorePath = process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
  if (!envApprovalStorePath) return undefined;
  if (envApprovalStorePath.includes('\0')) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: configured FOLIOWEAVE_APPROVAL_STORE_PATH is invalid');
  }
  return resolve(envApprovalStorePath);
}

async function collectApprovalStorePaths(
  dataRoot: string,
  approvalStoreId: string,
  approvalStorePath?: string,
): Promise<string[]> {
  const restoredPaths = (await readdir(dataRoot))
    .filter((name) => RESTORED_APPROVAL_STORE_PATTERN.test(name))
    .map((name) => join(dataRoot, name));
  const paths = new Set<string>([
    join(dataRoot, 'approval-records-v1.json'),
    join(dataRoot, `approval-records-restored-${approvalStoreId}.json`),
    ...restoredPaths,
  ]);
  if (approvalStorePath !== undefined) {
    paths.add(requireAbsolute(approvalStorePath, 'approval store path'));
  }
  const envApprovalStorePath = resolveEnvApprovalStorePath();
  if (envApprovalStorePath) {
    paths.add(envApprovalStorePath);
  }
  return [...paths];
}

async function assertNoCarriedOverApprovalGrants(
  dataRoot: string,
  approvalStoreId: string,
  approvalStorePath?: string,
): Promise<void> {
  const candidatePaths = await collectApprovalStorePaths(dataRoot, approvalStoreId, approvalStorePath);
  for (const candidatePath of candidatePaths) {
    await assertApprovalStoreFileEmpty(candidatePath);
  }
}

async function assertNoCarriedOverApprovalClaims(dataRoot: string): Promise<void> {
  const claimsRoot = join(dataRoot, 'approval-claims-v1');
  if (!(await exists(claimsRoot))) return;
  try {
    await requirePrivateDirectory(claimsRoot, 'approval claims store');
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval claims directory is unsafe', { cause: error });
  }
  for (const name of await readdir(claimsRoot)) {
    if (name === CLAIM_JOURNAL_FILENAME) {
      let bytes: Buffer;
      try {
        bytes = await readPrivateFile(join(claimsRoot, name), MAX_MANIFEST_BYTES, 'approval claims journal');
      } catch (error) {
        throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval claims journal is unsafe', { cause: error });
      }
      if (bytes.length > 0) {
        throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval claims journal contains carried-over entries');
      }
      continue;
    }
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: approval claims store contains lock files or recovery sidecars');
  }
}

async function assertNoCarriedOverAgentProposals(dataRoot: string): Promise<void> {
  const proposalsRoot = join(dataRoot, 'agent-proposals-v1');
  if (!(await exists(proposalsRoot))) return;
  try {
    await requirePrivateDirectory(proposalsRoot, 'agent proposals store');
  } catch (error) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: agent proposals directory is unsafe', { cause: error });
  }
  const entries = await readdir(proposalsRoot);
  if (entries.length > 0) {
    throw new Error('PREMATURE_RESTORE_MARKER_REMOVAL: agent proposals store contains carried-over proposal, claim, or receipt files');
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
 * approval HMAC key material are established and verified, and no prior grants,
 * claim journals, or agent proposals remain. Only after all prerequisites pass
 * is the restore marker unlinked.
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
    await ensureAndVerifyApprovalKey(canonicalDataRoot, marker, initializeIfMissing, options.previousKeySha256);
    await assertNoCarriedOverApprovalGrants(canonicalDataRoot, marker.approvalStoreId, options.approvalStorePath);
    await assertNoCarriedOverApprovalClaims(canonicalDataRoot);
    await assertNoCarriedOverAgentProposals(canonicalDataRoot);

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
