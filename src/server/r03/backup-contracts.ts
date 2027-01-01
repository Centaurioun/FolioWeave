import { z } from 'zod';
import type { BackupPayloadFileEntry, RepositoryDryRunResult } from '../backup-verifier.ts';
import type { ExcludedOrphanArtifactRecord } from '../local-backup-artifact-orphans.ts';
import { PROJECT_SOURCE_FILE_ID } from '../project-store-contract.ts';

export type { ExcludedOrphanArtifactRecord };

export const BACKUP_MANIFEST = 'backup-manifest-v1.json';
export const WORKSPACE = 'workspace-v1.json';
export const SOURCES = 'source-bytes';
export const SOURCE_ID = PROJECT_SOURCE_FILE_ID;
export const HASH = /^[a-f0-9]{64}$/;
export const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_MAX_FILES = 20_000;
export const MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
export const MAX_LEASE_LOCK_BYTES = 4096;
export const APPLICATION_MANIFEST = 'application-backup-manifest-v1.json';
export const APPLICATION_FORMAT = 'folioweave-application-backup-v1';
export const APPLICATION_RESTORE_STATE = 'application-restore-state-v1.json';
export const APP_STORE_ROOTS = ['projects-v1', 'artifacts-v1', 'native-jobs-v1'] as const;

export const PRODUCTION_RECOVERY = 'production-recovery-v1';

export function applicationStoreRoots(files: readonly BackupPayloadFileEntry[]): readonly string[] {
  return files.some(file => file.path.startsWith(PRODUCTION_RECOVERY + '/'))
    ? [...APP_STORE_ROOTS, PRODUCTION_RECOVERY] : APP_STORE_ROOTS;
}

const ProductionRecoverySchema = z.object({
  validationStatus: z.literal('inventory-verified'),
  scope: z.literal('recipes-stage-history-and-ledger-bound-drafts'),
  replayAllowed: z.literal(false),
  nativeReopenRequired: z.literal(true),
  recipes: z.number().int().positive().max(DEFAULT_MAX_FILES),
  stageLedgers: z.number().int().nonnegative().max(DEFAULT_MAX_FILES),
  interruptedRuns: z.number().int().nonnegative().max(DEFAULT_MAX_FILES),
  historicalPlanVersions: z.number().int().nonnegative().max(DEFAULT_MAX_FILES),
  draftBlobs: z.number().int().nonnegative().max(DEFAULT_MAX_FILES),
  workspaceSha256: z.string().regex(HASH),
  inventorySha256: z.string().regex(HASH),
}).strict();
export type ProductionRecovery = z.infer<typeof ProductionRecoverySchema>;

export const LEGACY_APP_DISPOSITIONS_V1 = [
  { id: 'projects', disposition: 'included-and-validated' },
  { id: 'artifacts', disposition: 'included-and-validated' },
  { id: 'native-jobs', disposition: 'included-recovered-no-replay' },
  { id: 'native-job-writer-lock', disposition: 'refuse-if-present' },
  { id: 'approvals', disposition: 'excluded-reauthorize' },
  { id: 'native-discovery', disposition: 'excluded-recreate-empty' },
  { id: 'native-materializations', disposition: 'excluded-regenerable-copies' },
  { id: 'native-worker-locks', disposition: 'excluded-ephemeral' },
  { id: 'external-configured-stores', disposition: 'excluded-not-under-data-root' },
  { id: 'other-data-root-entries', disposition: 'excluded-unclassified' },
] as const;

export const APP_DISPOSITIONS = [
  { id: 'projects', disposition: 'included-and-validated' },
  { id: 'artifacts', disposition: 'included-and-validated' },
  { id: 'native-jobs', disposition: 'included-recovered-no-replay' },
  { id: 'native-job-writer-lock', disposition: 'refuse-if-present' },
  { id: 'approvals', disposition: 'excluded-reauthorize' },
  { id: 'execution-authority', disposition: 'excluded-reprovision-offline' },
  { id: 'approval-claims', disposition: 'excluded-reconcile-before-backup' },
  { id: 'approval-hmac-key', disposition: 'excluded-reprovision-offline' },
  { id: 'native-discovery', disposition: 'excluded-recreate-empty' },
  { id: 'native-materializations', disposition: 'excluded-regenerable-copies' },
  { id: 'native-worker-locks', disposition: 'excluded-ephemeral' },
  { id: 'external-configured-stores', disposition: 'excluded-not-under-data-root' },
  { id: 'other-data-root-entries', disposition: 'excluded-unclassified' },
] as const;

export function applicationDispositions(recovery?: ProductionRecovery) {
  return recovery
    ? [...APP_DISPOSITIONS, { id: PRODUCTION_RECOVERY, disposition: 'included-history-only-no-replay' }]
    : APP_DISPOSITIONS;
}

export function legacyApplicationDispositionsV1(recovery?: ProductionRecovery) {
  return recovery
    ? [...LEGACY_APP_DISPOSITIONS_V1, { id: PRODUCTION_RECOVERY, disposition: 'included-history-only-no-replay' }]
    : LEGACY_APP_DISPOSITIONS_V1;
}

export const LOCAL_DATA_LEASE_BOUNDARY = {
  isolationModel: 'single-user-local-os-account',
  filesystemRequirement: 'local-posix-o-excl-non-network',
  networkFilesystemsSupported: false,
  autoBreakStaleLocks: false,
  encryptionAtRest: 'os-volume-and-destination-required',
} as const;

const BackupFileSchema = z.object({
  path: z.string().min(1).max(160),
  sha256: z.string().regex(HASH),
  sizeBytes: z.number().int().nonnegative().max(DEFAULT_MAX_BYTES),
}).strict();

export const BackupManifestSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal('folioweave-local-backup-v1'),
  backupId: z.string().uuid(),
  createdAt: z.string().datetime(),
  fileCount: z.number().int().positive().max(DEFAULT_MAX_FILES),
  totalBytes: z.number().int().nonnegative().max(DEFAULT_MAX_BYTES),
  files: z.array(BackupFileSchema).min(1).max(DEFAULT_MAX_FILES),
}).strict();

export const AuthorizationBoundarySchema = z.object({
  priorApprovalKeySha256: z.string().regex(HASH).optional(),
  priorAuthorityGeneration: z.string().uuid().optional(),
}).strict();

export const ApplicationManifestSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal(APPLICATION_FORMAT),
  backupId: z.string().uuid(),
  createdAt: z.string().datetime(),
  fileCount: z.number().int().positive().max(DEFAULT_MAX_FILES),
  totalBytes: z.number().int().nonnegative().max(DEFAULT_MAX_BYTES),
  productionRecovery: ProductionRecoverySchema.optional(),
  stores: z.array(z.object({ id: z.string().min(1).max(64), disposition: z.string().min(1).max(64) }).strict())
    .min(LEGACY_APP_DISPOSITIONS_V1.length)
    .max(APP_DISPOSITIONS.length + 1),
  files: z.array(BackupFileSchema).min(1).max(DEFAULT_MAX_FILES),
  authorizationBoundary: AuthorizationBoundarySchema.optional(),
}).strict().refine(
  manifest =>
    manifest.stores.length === applicationDispositions(manifest.productionRecovery).length ||
    manifest.stores.length === legacyApplicationDispositionsV1(manifest.productionRecovery).length,
);

export type BackupManifest = z.infer<typeof BackupManifestSchema>;
export type AuthorizationBoundary = z.infer<typeof AuthorizationBoundarySchema>;
export type ApplicationManifest = z.infer<typeof ApplicationManifestSchema>;

export type RestoreFaultPoint =
  | 'before-acquire-lease'
  | 'after-acquire-lease-before-stage'
  | 'before-publish-chmod'
  | 'before-publish-staged-sync'
  | 'before-publish-rename'
  | 'after-publish-rename-before-parent-sync';

export interface LocalBackupOptions {
  /** Cancellation is observed between transfers and before manifest publication or restore rename. */
  signal?: AbortSignal;
  maxBytes?: number;
  maxFiles?: number;
  now?: () => Date;
  onFileHashed?: (event: { path: string; phase: 'transfer' | 'verify' | 'delta-rehash' }) => void;
  /** Run a bounded read-only ProjectRepository load on restore (default true). */
  dryRunRepositoryLoad?: boolean;
  maxDryRunBlobBytes?: number;
  onRepositoryDryRun?: (result: RepositoryDryRunResult) => void;
  /** Opt-in for createApplicationBackup only: skip verified unmanifested artifact blobs without mutating dataRoot. */
  excludeOrphanArtifacts?: boolean;
  /** Deterministic fault points used by focused recovery/atomicity tests. */
  fault?: (point: RestoreFaultPoint) => void | Promise<void>;
}

export function checkTransferCancellation(options: LocalBackupOptions): void {
  options.signal?.throwIfAborted();
}

export function withTransferCancellation<T extends LocalBackupOptions>(options: T): T {
  const { signal, onFileHashed } = options;
  if (!signal) return options;
  signal.throwIfAborted();
  return {
    ...options,
    onFileHashed(event: Parameters<NonNullable<LocalBackupOptions['onFileHashed']>>[0]) {
      onFileHashed?.(event);
      signal.throwIfAborted();
    },
  };
}

export interface LocalBackupResult {
  backupId: string;
  fileCount: number;
  totalBytes: number;
  manifestPath: string;
  productionRecovery?: ProductionRecovery;
  /** Present for restores; records source-byte verification separately from repository-load validation. */
  projectStoreVerification?: {
    verifiedBlobTotalBytes: number;
    repositoryDryRun: RepositoryDryRunResult;
  };
  /** Present for createApplicationBackup when excludeOrphanArtifacts is enabled. */
  excludedOrphanArtifacts?: ExcludedOrphanArtifactRecord[];
}

export interface LocalDataLease {
  readonly lockPath: string;
  release(): Promise<void>;
  releaseSync(): void;
}

export interface LocalDataLeaseDiagnostics {
  readonly code: 'EEXIST';
  readonly lockPath: string;
  readonly pid: number | null;
  readonly hostname: string | null;
  readonly acquiredAt: string | null;
  readonly status: 'parsed-json' | 'legacy-pid' | 'malformed-or-unrecognized' | 'symlink-or-nonregular' | 'unreadable';
}

export interface ApplicationTransferState {
  fileMap: Map<string, BackupPayloadFileEntry>;
  identityMap: Map<string, { dev: number; ino: number }>;
  totalBytes: number;
}

export class LocalDataLeaseConflictError extends Error {
  readonly code = 'EEXIST' as const;
  readonly diagnostics: LocalDataLeaseDiagnostics;

  constructor(diagnostics: LocalDataLeaseDiagnostics) {
    super(
      `FolioWeave data root is active or has a stale lease at ${diagnostics.lockPath} ` +
      `(pid=${diagnostics.pid ?? 'unknown'}, hostname=${diagnostics.hostname ?? 'unknown'}, ` +
      `acquiredAt=${diagnostics.acquiredAt ?? 'unknown'}, status=${diagnostics.status}); ` +
      'stop all writers and inspect the lease before retrying',
    );
    this.name = 'LocalDataLeaseConflictError';
    this.diagnostics = diagnostics;
  }
}

export class RestorePostPublishSyncError extends Error {
  readonly published = true as const;
  readonly target: string;
  readonly parent: string;

  constructor(
    target: string,
    parent: string,
    cause: unknown,
    stage: 'parent-sync' | 'post-rename-verification' = 'parent-sync',
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    const reason =
      stage === 'post-rename-verification'
        ? `post-rename verification failed (${detail})`
        : `syncing parent directory ${parent} failed (${detail})`;
    super(
      `Restore published at ${target}, but ${reason}; ` +
      'the restored destination is already in place and was not rolled back',
      { cause },
    );
    this.name = 'RestorePostPublishSyncError';
    this.target = target;
    this.parent = parent;
  }
}
