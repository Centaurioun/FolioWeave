import type { Stats } from 'node:fs';
import { lstat, mkdir, readdir, unlink } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { inspectAuthorityStorage } from '../execution-authority-files.ts';
import { openExecutionAuthority } from '../execution-authority-store.ts';
import { initializeNativeApprovalKey, loadNativeApprovalKey } from '../native-approval-key.ts';
import { NativeJobStore } from '../native-job-store.ts';
import { streamHashPrivateFileWithIdentity } from '../backup-verifier.ts';
import { APPLICATION_RESTORE_STATE, MAX_MANIFEST_BYTES } from './backup-contracts.ts';
import {
  exists,
  isWithin,
  ownedByCurrentUser,
  readPrivateFile,
  requireAbsolute,
  requirePrivateDirectory,
  syncDirectory,
} from './backup-fs.ts';
import { acquireLocalDataLease } from './local-data-lease.ts';
import {
  quarantineLocalCarryoverArtifacts,
  resolveCarryoverQuarantineTarget,
  type CarryoverCategory,
  type LocalCarryoverTarget,
  type QuarantinedCarryoverEntry,
} from './restore-carryover-quarantine.ts';

export type { CarryoverCategory, QuarantinedCarryoverEntry };

const AUTHORITY_OPERATIONAL_TABLES = [
  'runs',
  'approvals',
  'admissions',
  'reservations',
  'dispatch_bindings',
  'pre_intent_bindings',
  'recovery_receipts',
  'retirements',
  'audit',
] as const;

const RESTORED_APPROVAL_FILE_PATTERN = /^approval-records-restored-.*\.json$/;

const RestoreStateMarkerSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal('folioweave-restore-state-v1'),
  approvalStoreId: z.string().regex(/^[a-f0-9-]{36}$/),
  authorizationResetRequired: z.literal(true),
}).strict();

export interface CompleteRestoreReprovisionOptions {
  readonly authorityRoot?: string;
  readonly approvalStorePath?: string;
  readonly quarantineCarryoverDir?: string;
  readonly initializeIfMissing?: boolean;
  readonly now?: () => Date;
}

export interface CompleteRestoreReprovisionResult {
  readonly markerRemoved: true;
  readonly approvalStoreId: string;
  readonly authorityRoot: string;
  readonly approvalKeyVerified: true;
  readonly verifiedAt: string;
  readonly quarantineRoot?: string;
  readonly quarantineManifestPath?: string;
  readonly quarantinedEntries?: readonly QuarantinedCarryoverEntry[];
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

async function initializeAuthorityIfMissing(authorityRoot: string): Promise<void> {
  if (inspectAuthorityStorage(authorityRoot) !== 'absent') return;
  await mkdir(authorityRoot, { recursive: false, mode: 0o700 });
  const store = openExecutionAuthority({ dataRoot: authorityRoot, initialize: true });
  store.close();
  await mkdir(join(authorityRoot, 'recovery-receipts'), { recursive: false, mode: 0o700 });
  await syncDirectory(authorityRoot);
}

async function verifyFreshAuthorityReadOnly(authorityRoot: string): Promise<string | null> {
  if (inspectAuthorityStorage(authorityRoot) !== 'present') {
    return 'execution-authority: fresh execution authority must be established and verified';
  }
  let hasHistory = false;
  try {
    const store = openExecutionAuthority({ dataRoot: authorityRoot });
    try {
      hasHistory = store.recoveryState().hasHistory;
    } finally {
      store.close();
    }
  } catch {
    return 'execution-authority: execution authority identity or schema verification failed';
  }
  if (hasHistory) {
    return 'execution-authority: RESTORED_AUTHORITY_NOT_FRESH (execution authority contains carried-over history)';
  }
  const dbPath = join(authorityRoot, 'execution-authority-v1.sqlite');
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const populatedTables: string[] = [];
    for (const table of AUTHORITY_OPERATIONAL_TABLES) {
      const row = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count?: number | bigint } | undefined;
      const count = typeof row?.count === 'bigint' ? Number(row.count) : Number(row?.count ?? 0);
      if (!Number.isFinite(count) || count !== 0) {
        populatedTables.push(table);
      }
    }
    if (populatedTables.length > 0) {
      return `execution-authority: SQLite authority contains carried-over rows (${populatedTables.join(', ')})`;
    }
  } catch {
    return 'execution-authority: failed to verify empty SQLite authority tables';
  } finally {
    db?.close();
  }
  try {
    const receipts = await readdir(join(authorityRoot, 'recovery-receipts'));
    if (receipts.length > 0) {
      return 'execution-authority: recovery-receipts directory is not empty';
    }
  } catch {
    return 'execution-authority: recovery-receipts directory is unreadable';
  }
  return null;
}

function isPrivateRegularOwnedFile(stat: Stats | undefined): boolean {
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  if (stat.nlink !== 1) return false;
  return (stat.mode & 0o077) === 0 && ownedByCurrentUser(stat.uid);
}

function hasExternalApprovalKeyConflict(): boolean {
  return Boolean(process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY || process.env.FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE);
}

async function verifyFreshApprovalKeyReadOnly(dataRoot: string, markerMtimeNs: bigint): Promise<string | null> {
  if (hasExternalApprovalKeyConflict()) {
    return 'approval-hmac-key: external FOLIOWEAVE_APPROVAL_HMAC_KEY or FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE conflicts with local post-restore key rotation';
  }
  const keyPath = join(dataRoot, 'native-approval-hmac.key');
  const stat = await lstat(keyPath).catch(() => undefined);
  if (!isPrivateRegularOwnedFile(stat)) {
    return 'approval-hmac-key: fresh approval HMAC key file must exist with owner-only permissions';
  }
  const bigStat = await lstat(keyPath, { bigint: true });
  if (bigStat.mtimeNs < markerMtimeNs) {
    return 'approval-hmac-key: approval HMAC key predates restore marker and must be rotated';
  }
  let loaded: string | undefined;
  try {
    loaded = await loadNativeApprovalKey({ dataRoot, keyFile: keyPath });
  } catch {
    return 'approval-hmac-key: approval HMAC key verification failed';
  }
  if (!loaded) {
    return 'approval-hmac-key: approval HMAC key material is missing';
  }
  return null;
}

function isEmptyApprovalRecordsPayload(parsed: unknown): boolean {
  if (Array.isArray(parsed)) return parsed.length === 0;
  if (!parsed || typeof parsed !== 'object') return false;
  const candidate = parsed as { schemaVersion?: unknown; records?: unknown };
  return candidate.schemaVersion === 1 && Array.isArray(candidate.records) && candidate.records.length === 0;
}

async function verifyApprovalFileEmptyOrAbsent(filePath: string, category: string): Promise<string | null> {
  if (!(await exists(filePath))) return null;
  let bytes: Buffer;
  try {
    bytes = await readPrivateFile(filePath, MAX_MANIFEST_BYTES, category);
  } catch {
    return `${category}: approval records file is unsafe`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    return `${category}: approval records file is invalid`;
  }
  if (!isEmptyApprovalRecordsPayload(parsed)) {
    return `${category}: prior session approval grants must not carry over`;
  }
  return null;
}

async function listRestoredApprovalRecordFiles(dataRoot: string): Promise<string[]> {
  const names = (await readdir(dataRoot)).sort();
  return names.filter((name) => RESTORED_APPROVAL_FILE_PATTERN.test(name));
}

async function verifyClaimJournalEmptyOrAbsent(dataRoot: string): Promise<string | null> {
  const claimsRoot = join(dataRoot, 'approval-claims-v1');
  if (!(await exists(claimsRoot))) return null;
  try {
    await requirePrivateDirectory(claimsRoot, 'approval claims store');
  } catch {
    return 'approval-claims: approval-claims-v1 directory is unsafe';
  }
  const names = (await readdir(claimsRoot)).sort();
  if (names.length === 0) return null;
  if (names.length === 1 && names[0] === 'approval-claims.journal') {
    const stat = await lstat(join(claimsRoot, 'approval-claims.journal')).catch(() => undefined);
    if (isPrivateRegularOwnedFile(stat) && stat!.size === 0) return null;
  }
  return 'approval-claims: carried-over approval claim journal entries detected';
}

async function verifyAgentProposalsEmptyOrAbsent(dataRoot: string): Promise<string | null> {
  const proposalsRoot = join(dataRoot, 'agent-proposals-v1');
  if (!(await exists(proposalsRoot))) return null;
  try {
    await requirePrivateDirectory(proposalsRoot, 'agent proposals store');
  } catch {
    return 'agent-proposals: agent-proposals-v1 directory is unsafe';
  }
  const names = await readdir(proposalsRoot);
  if (names.length > 0) {
    return 'agent-proposals: carried-over agent proposal artifacts detected';
  }
  return null;
}

function resolveConfiguredApprovalStorePath(options: CompleteRestoreReprovisionOptions): string | undefined {
  if (options.approvalStorePath !== undefined) {
    return requireAbsolute(options.approvalStorePath, 'approval store path');
  }
  const envPath = process.env.FOLIOWEAVE_APPROVAL_STORE_PATH;
  if (!envPath) return undefined;
  return resolve(envPath);
}

async function detectLocalCarryoverTargets(
  canonicalDataRoot: string,
  authorityRoot: string,
): Promise<LocalCarryoverTarget[]> {
  const targets: LocalCarryoverTarget[] = [];

  const defaultApprovalPath = join(canonicalDataRoot, 'approval-records-v1.json');
  if (await verifyApprovalFileEmptyOrAbsent(defaultApprovalPath, 'approval-records')) {
    targets.push({
      category: 'approval-records',
      relativePath: 'approval-records-v1.json',
      absolutePath: defaultApprovalPath,
    });
  }

  for (const name of await listRestoredApprovalRecordFiles(canonicalDataRoot)) {
    const restoredPath = join(canonicalDataRoot, name);
    if (await verifyApprovalFileEmptyOrAbsent(restoredPath, 'restored-approval-records')) {
      targets.push({
        category: 'restored-approval-records',
        relativePath: name,
        absolutePath: restoredPath,
      });
    }
  }

  if (await verifyClaimJournalEmptyOrAbsent(canonicalDataRoot)) {
    targets.push({
      category: 'approval-claims',
      relativePath: 'approval-claims-v1',
      absolutePath: join(canonicalDataRoot, 'approval-claims-v1'),
    });
  }

  if (await verifyAgentProposalsEmptyOrAbsent(canonicalDataRoot)) {
    targets.push({
      category: 'agent-proposals',
      relativePath: 'agent-proposals-v1',
      absolutePath: join(canonicalDataRoot, 'agent-proposals-v1'),
    });
  }

  const localAuthority = isWithin(canonicalDataRoot, authorityRoot) && authorityRoot !== canonicalDataRoot;
  if (localAuthority && (await exists(authorityRoot)) && (await verifyFreshAuthorityReadOnly(authorityRoot))) {
    targets.push({
      category: 'execution-authority',
      relativePath: relative(canonicalDataRoot, authorityRoot).split(sep).join('/'),
      absolutePath: authorityRoot,
    });
  }

  const keyPath = join(canonicalDataRoot, 'native-approval-hmac.key');
  if (await exists(keyPath)) {
    targets.push({
      category: 'approval-hmac-key',
      relativePath: 'native-approval-hmac.key',
      absolutePath: keyPath,
    });
  }

  return targets;
}

async function verifyAllFreshnessInvariants(params: {
  canonicalDataRoot: string;
  authorityRoot: string;
  configuredApprovalStorePath?: string;
  markerMtimeNs: bigint;
}): Promise<void> {
  const { canonicalDataRoot, authorityRoot, configuredApprovalStorePath, markerMtimeNs } = params;
  const violations: string[] = [];

  const authorityIssue = await verifyFreshAuthorityReadOnly(authorityRoot);
  if (authorityIssue) violations.push(authorityIssue);

  const keyIssue = await verifyFreshApprovalKeyReadOnly(canonicalDataRoot, markerMtimeNs);
  if (keyIssue) violations.push(keyIssue);

  const defaultApprovalPath = join(canonicalDataRoot, 'approval-records-v1.json');
  const defaultApprovalIssue = await verifyApprovalFileEmptyOrAbsent(defaultApprovalPath, 'approval-records');
  if (defaultApprovalIssue) violations.push(defaultApprovalIssue);

  for (const name of await listRestoredApprovalRecordFiles(canonicalDataRoot)) {
    const issue = await verifyApprovalFileEmptyOrAbsent(join(canonicalDataRoot, name), `restored-approval-records(${name})`);
    if (issue) violations.push(issue);
  }

  if (configuredApprovalStorePath && configuredApprovalStorePath !== defaultApprovalPath) {
    const externalIssue = await verifyApprovalFileEmptyOrAbsent(
      configuredApprovalStorePath,
      'external-approval-records',
    );
    if (externalIssue) violations.push(externalIssue);
  }

  const claimIssue = await verifyClaimJournalEmptyOrAbsent(canonicalDataRoot);
  if (claimIssue) violations.push(claimIssue);

  const proposalIssue = await verifyAgentProposalsEmptyOrAbsent(canonicalDataRoot);
  if (proposalIssue) violations.push(proposalIssue);

  if (violations.length > 0) {
    throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: ${violations.join('; ')}`);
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
 * `application-restore-state-v1.json` until fresh execution authority,
 * rotated approval HMAC key material, and empty approval/claim/proposal stores
 * are verified. When `quarantineCarryoverDir` is explicitly supplied, local
 * carry-over artifacts under `dataRoot` are isolated into a new private `0o700`
 * directory with a SHA-256 manifest before initializing missing stores and
 * running full read-only verification.
 */
export async function completeRestoreReprovision(
  dataRoot: string,
  options: CompleteRestoreReprovisionOptions = {},
): Promise<CompleteRestoreReprovisionResult> {
  const canonicalDataRoot = await requirePrivateDirectory(dataRoot, 'restored data root');
  const authorityRoot = requireAbsolute(
    options.authorityRoot ?? join(canonicalDataRoot, 'execution-authority-v1'),
    'execution authority root',
  );
  const configuredApprovalStorePath = resolveConfiguredApprovalStorePath(options);
  const quarantineTarget = options.quarantineCarryoverDir !== undefined
    ? await resolveCarryoverQuarantineTarget(canonicalDataRoot, authorityRoot, options.quarantineCarryoverDir)
    : undefined;
  const now = options.now ?? (() => new Date());

  const lease = await acquireLocalDataLease(canonicalDataRoot, { adjustRootPermissions: false });
  try {
    const marker = await readAndPinRestoreMarker(canonicalDataRoot);
    await assertCleanNativeJobRecovery(canonicalDataRoot);

    if (hasExternalApprovalKeyConflict()) {
      throw new Error(
        'PREMATURE_RESTORE_MARKER_REMOVAL: external FOLIOWEAVE_APPROVAL_HMAC_KEY or FOLIOWEAVE_APPROVAL_HMAC_KEY_FILE conflicts with local post-restore key rotation',
      );
    }
    if (configuredApprovalStorePath && !isWithin(canonicalDataRoot, configuredApprovalStorePath)) {
      const externalIssue = await verifyApprovalFileEmptyOrAbsent(
        configuredApprovalStorePath,
        'external-approval-records',
      );
      if (externalIssue) {
        throw new Error(`PREMATURE_RESTORE_MARKER_REMOVAL: ${externalIssue}`);
      }
    }

    let quarantineResult:
      | { quarantineRoot: string; manifestPath: string; entries: readonly QuarantinedCarryoverEntry[] }
      | undefined;
    if (quarantineTarget) {
      const targets = await detectLocalCarryoverTargets(canonicalDataRoot, authorityRoot);
      const quarantined = await quarantineLocalCarryoverArtifacts({
        canonicalDataRoot,
        quarantineRoot: quarantineTarget,
        approvalStoreId: marker.approvalStoreId,
        targets,
        now,
      });
      quarantineResult = {
        quarantineRoot: quarantined.quarantineRoot,
        manifestPath: quarantined.manifestPath,
        entries: quarantined.entries,
      };
    }

    const initializeIfMissing = options.initializeIfMissing ?? false;
    if (initializeIfMissing) {
      await initializeAuthorityIfMissing(authorityRoot);
      if (!(await exists(join(canonicalDataRoot, 'native-approval-hmac.key')))) {
        await initializeNativeApprovalKey(canonicalDataRoot);
      }
    }

    await verifyAllFreshnessInvariants({
      canonicalDataRoot,
      authorityRoot,
      configuredApprovalStorePath,
      markerMtimeNs: marker.mtimeNs,
    });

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
      verifiedAt: now().toISOString(),
      ...(quarantineResult
        ? {
            quarantineRoot: quarantineResult.quarantineRoot,
            quarantineManifestPath: quarantineResult.manifestPath,
            quarantinedEntries: quarantineResult.entries,
          }
        : {}),
    };
  } finally {
    await lease.release();
  }
}
