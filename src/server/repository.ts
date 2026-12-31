import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import {
  DesignProfile,
  IdmlInspectionReport,
  IssueCompositionRecord,
  IssuePlanTransitionAuditRecord,
  LayoutArchetype,
  NativeArtifactMetadata,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import { deriveArchetypesFromIdml } from '../../packages/issue-planner/src/index.ts';
import {
  buildDesignDnaReviewResponse,
  buildProjectDesignDnaBundleView,
  getProjectDesignDnaProjectionView,
  getProjectDesignDnaSummaryView,
  getProjectDesignProfileForEraView,
  prepareDesignDnaArchetypeReview,
  prepareDesignDnaExtraction,
  prepareDesignDnaOverride,
  prepareDesignDnaRuleReview,
  type DesignDnaExtractionOptions,
  type DesignDnaOverrideInput,
  type DesignDnaReviewInput,
  type DesignStateReadView,
} from './r06/design-state.ts';
import {
  LEGACY_MANIFEST_FILENAME,
  MAX_WORKSPACE_MANIFEST_BYTES,
  WORKSPACE_DB_FILENAME,
  type DbRow,
  type PreparedStatements,
} from './r06/sqlite-schema.ts';
import {
  createFreshSqliteDatabase,
  ensureWalPrivateModes,
  ensureWritableDataRoot,
  openExistingSqliteDatabase,
  probeFileExists,
  probePrivateDatabaseExists,
  requireExistingPrivateDirectory,
  runSqliteWriteTransaction,
  throwReadOnlyMissingWorkspaceError,
} from './r06/sqlite-database.ts';
import {
  buildNewProjectSeedRecords,
  buildSqliteDesignStateReadView,
  buildSqliteWorkspaceSnapshot,
  normalizeRepositoryOptions,
  readVerifiedSourceBufferAsync,
  readVerifiedSourceBufferSync,
  validateSqliteIssueCompositionWrite,
  validateSqliteIssuePlanWrite,
  verifyAllSqliteSources,
} from './r06/sqlite-records.ts';
import {
  migrateLegacyWorkspace as runMigrateLegacyWorkspace,
  seedDemoWorkspace as runSeedDemoWorkspace,
  validatePersistedMetadataOnStartup as runValidatePersistedMetadataOnStartup,
  verifyLegacyWorkspaceDryRun as runVerifyLegacyWorkspaceDryRun,
} from './r06/sqlite-migration.ts';
import {
  ingestBufferImpl,
  ingestFilePathImpl,
  ingestPublishedSourceImpl,
  type IngestSourceResult,
  type PublishAcceptedSourceParams,
  type SqliteIngestionHost,
} from './r06/sqlite-ingestion.ts';
import {
  assertWorkspaceQuotaImpl,
  reconcileSourceStorageDirectoryImpl,
} from './r06/sqlite-storage-accounting.ts';
import type { ProjectWorkspaceSnapshot } from './r06/project-projections.ts';
import type {
  SourceStorageAccountingSnapshot,
  SourceStorageAccountingUnreliableReason,
} from './r06/source-storage.ts';
import { LocalArtifactStore } from './artifact-store.ts';
import {
  EditorialOverrideTrace,
  type DesignDnaConstraintBundle,
} from '../../packages/design-dna/src/index.ts';
import {
  AutoDesignDnaExtractionStatus,
  PersistedProjectDesignDnaState,
  ProjectDesignDnaSummary,
  buildProjectDesignDnaSummary,
} from './design-dna-state.ts';
import {
  assertProjectRepositoryStoreRoot,
  assertProjectRepositoryWritable,
  isProjectRepositoryBound,
  withProjectWriterOperation,
} from './writer-authority.ts';

export { WORKSPACE_DB_FILENAME };
export type {
  ProjectWorkspaceSnapshot,
  SourceStorageAccountingSnapshot,
  SourceStorageAccountingUnreliableReason,
};

export function sanitizeFilename(rawName: string): string {
  const base = rawName.split(/[/\\]/).pop() || 'unnamed-file';
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
}

export type RepositoryFaultStage =
  | 'manifest-write'
  | 'manifest-rename'
  | 'manifest-directory-fsync'
  | 'blob-cleanup';

export type ProjectRepositoryFaultStage = RepositoryFaultStage;
export type ProjectRepositoryAccessMode = 'read-write' | 'read-only';

export class WorkspaceNotInitializedError extends Error {
  readonly code = 'WORKSPACE_NOT_INITIALIZED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceNotInitializedError';
  }
}

export interface ProjectRepositoryOptions {
  fault?: (stage: RepositoryFaultStage) => void;
  artifactStore?: LocalArtifactStore;
  accessMode?: ProjectRepositoryAccessMode;
  maxStoredFiles?: number;
  maxStoredBytes?: number;
  maxManifestBytes?: number;
}

export interface ProjectRepositoryLimits extends ProjectRepositoryOptions {}

export interface IngestPublishedSourceRequest {
  projectId: string;
  originalName: string;
  artifact: NativeArtifactMetadata;
  isSampleData: boolean;
  source?: { bytes?: Buffer; sourceFilePath?: string };
}

export interface IngestFilePathRequest {
  projectId: string;
  originalName: string;
  sourceFilePath: string;
  isSampleData: boolean;
  targetArtifactStore?: LocalArtifactStore;
}

export class ProjectRepository {
  private db: DatabaseSync | null = null;
  private stmts: PreparedStatements | null = null;
  private primaryArtifactStore: LocalArtifactStore | null = null;
  private fallbackArtifactStore: LocalArtifactStore | null = null;
  private derivedArchetypeCache = new Map<string, { sha256: string; archetypes: LayoutArchetype[] }>();
  private activeBlobBytes = 0;
  private activeFileCount = 0;
  private retainedLegacyBlobBytes = 0;
  private retainedLegacyBlobCount = 0;
  private unreferencedBlobBytes = 0;
  private unreferencedBlobCount = 0;
  private accountingReliable = false;
  private accountingUnreliableReason: SourceStorageAccountingUnreliableReason | null = null;
  private admissionQueue: Promise<void> = Promise.resolve();
  private persistenceUncertain = false;
  private uncertainHiddenProjectIds = new Set<string>();
  private uncertainCompositionOverrides = new Map<string, IssueCompositionRecord | undefined>();
  private initialized = false;
  private initializing = false;
  private initializationPromise: Promise<void> | null = null;
  private dataRoot: string;
  private readonly fault?: (stage: RepositoryFaultStage) => void;
  private readonly accessModeValue: ProjectRepositoryAccessMode;
  private readonly maxStoredFiles: number;
  private readonly maxStoredBytes: number;
  private readonly maxManifestBytes: number;

  constructor(
    dataRoot = path.join(os.homedir(), '.local', 'share', 'folioweave', 'projects-v1'),
    faultOrOptions?: ((stage: RepositoryFaultStage) => void) | ProjectRepositoryOptions,
    options: ProjectRepositoryOptions = {},
  ) {
    const normalized = normalizeRepositoryOptions(dataRoot, faultOrOptions, options, 'read-write');
    this.dataRoot = normalized.dataRoot;
    this.fault = normalized.fault;
    this.accessModeValue = normalized.accessMode;
    this.primaryArtifactStore = normalized.artifactStore;
    this.maxStoredFiles = normalized.maxStoredFiles;
    this.maxStoredBytes = normalized.maxStoredBytes;
    this.maxManifestBytes = normalized.maxManifestBytes;
  }

  get accessMode(): ProjectRepositoryAccessMode { return this.accessModeValue; }
  get isReadOnly(): boolean { return this.accessModeValue === 'read-only'; }
  get isInitialized(): boolean { return this.initialized; }
  getDataRoot(): string { return this.dataRoot; }
  getDatabasePath(): string { return path.join(this.dataRoot, WORKSPACE_DB_FILENAME); }
  /** Internal authority binding target; this path does not itself grant write access. */
  writerAuthorityDataRoot(): string { return this.dataRoot; }

  attachArtifactStore(store: LocalArtifactStore): void {
    if (this.primaryArtifactStore === store) return;
    const canKeepFallback = this.initialized && this.primaryArtifactStore !== null;
    if (canKeepFallback && !this.fallbackArtifactStore) {
      this.fallbackArtifactStore = this.primaryArtifactStore;
    }
    this.primaryArtifactStore = store;
    if (this.initialized && this.stmts) {
      this.reconcileSourceStorageDirectory();
    }
  }

  configureDataRoot(root: string): void {
    assertProjectRepositoryStoreRoot(this, root);
    if (this.initialized) {
      if (path.resolve(root) !== this.dataRoot) {
        throw new Error('Project data root cannot change after repository initialization');
      }
      return;
    }
    if (!path.isAbsolute(root)) throw new Error('Project data root must be absolute');
    this.dataRoot = path.resolve(root);
  }

  async ensureInitialized(): Promise<void> {
    if (this.isReadOnly) return this.ensureInitializedInternal();
    return withProjectWriterOperation(this, () => this.ensureInitializedInternal());
  }

  private async ensureInitializedInternal(): Promise<void> {
    if (this.initialized) return;
    if (this.initializationPromise) return this.initializationPromise;
    // An unbound instance may read an existing workspace without repairs or writes.
    // Creating a workspace or seeding its initial data requires the server lease.
    const unbound = !this.isReadOnly && !isProjectRepositoryBound(this);
    const hasPersisted = existsSync(this.getDatabasePath()) || existsSync(path.join(this.dataRoot, LEGACY_MANIFEST_FILENAME));
    if (unbound && !hasPersisted) throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
    this.initializing = true;
    this.initializationPromise = this.initializeWorkspace(this.isReadOnly || unbound).finally(() => {
      this.initializing = false;
      if (!this.initialized) this.initializationPromise = null;
    });
    return this.initializationPromise;
  }

  checkpoint(): void {
    if (!this.db || this.isReadOnly) return;
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    ensureWalPrivateModes(this.getDatabasePath());
  }

  close(): void {
    if (!this.db) return;
    if (!this.isReadOnly) {
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* best-effort */ }
    }
    this.db.close();
    this.db = null;
    this.stmts = null;
    this.derivedArchetypeCache.clear();
    this.initialized = false;
    this.initializationPromise = null;
  }

  private async ensureArtifactStoreLoaded(): Promise<LocalArtifactStore> {
    let loadedNow = false;
    if (!this.primaryArtifactStore) {
      this.primaryArtifactStore = new LocalArtifactStore(path.join(this.dataRoot, 'artifacts-v1'));
    }
    if (!this.primaryArtifactStore.isLoaded) {
      await this.primaryArtifactStore.load();
      loadedNow = true;
    }
    if (this.fallbackArtifactStore && !this.fallbackArtifactStore.isLoaded) {
      await this.fallbackArtifactStore.load();
      loadedNow = true;
    }
    if (loadedNow && this.stmts) {
      this.reconcileSourceStorageDirectory();
    }
    return this.primaryArtifactStore;
  }

  private async ensureExistingArtifactStoreIfPresent(readOnly = false): Promise<void> {
    if (this.primaryArtifactStore && !this.primaryArtifactStore.isLoaded) {
      await this.primaryArtifactStore.load({ readOnly });
    }
    const embeddedRoot = path.join(this.dataRoot, 'artifacts-v1');
    if (!existsSync(embeddedRoot)) return;
    if (!this.primaryArtifactStore) {
      this.primaryArtifactStore = new LocalArtifactStore(embeddedRoot);
      await this.primaryArtifactStore.load({ readOnly });
      return;
    }
    const needsFallback = this.primaryArtifactStore.getRoot() !== embeddedRoot && !this.fallbackArtifactStore;
    if (needsFallback) {
      this.fallbackArtifactStore = new LocalArtifactStore(embeddedRoot);
      await this.fallbackArtifactStore.load({ readOnly });
    }
  }

  private resolveArtifactStoreForId(artifactId: string): LocalArtifactStore | null {
    if (this.primaryArtifactStore?.isLoaded && this.primaryArtifactStore.getSync(artifactId)) {
      return this.primaryArtifactStore;
    }
    if (this.fallbackArtifactStore?.isLoaded && this.fallbackArtifactStore.getSync(artifactId)) {
      return this.fallbackArtifactStore;
    }
    return this.primaryArtifactStore ?? this.fallbackArtifactStore;
  }

  private async initializeWorkspace(readOnly = false): Promise<void> {
    if (this.initialized) return;
    this.derivedArchetypeCache.clear();
    if (readOnly) {
      requireExistingPrivateDirectory(this.dataRoot, 'project persistence root', (m) => new WorkspaceNotInitializedError(m));
    } else {
      this.assertWritable();
      ensureWritableDataRoot(this.dataRoot);
    }
    const dbPath = this.getDatabasePath();
    const legacyManifestPath = path.join(this.dataRoot, LEGACY_MANIFEST_FILENAME);
    try {
      if (probePrivateDatabaseExists(dbPath)) {
        await this.ensureExistingArtifactStoreIfPresent(readOnly);
        this.openExistingDatabase(dbPath, readOnly);
        this.initialized = true;
        return;
      }
      const legacyExists = probeFileExists(legacyManifestPath);
      if (readOnly) {
        this.resetUninitializedState();
        throwReadOnlyMissingWorkspaceError(
          legacyExists,
          LEGACY_MANIFEST_FILENAME,
          WORKSPACE_DB_FILENAME,
          (m) => new WorkspaceNotInitializedError(m),
        );
      }
      if (legacyExists) {
        await runMigrateLegacyWorkspace({
          dataRoot: this.dataRoot,
          legacyManifestPath,
          dbPath,
          maxManifestBytes: this.maxManifestBytes,
          ensureArtifactStoreLoaded: () => this.ensureArtifactStoreLoaded(),
        });
        this.openExistingDatabase(dbPath, false);
        this.initialized = true;
        return;
      }
    } catch (error) {
      if (readOnly) this.resetUninitializedState();
      throw error;
    }
    await this.initializeFreshWorkspace(dbPath);
  }

  private async initializeFreshWorkspace(dbPath: string): Promise<void> {
    await this.ensureArtifactStoreLoaded();
    const handle = createFreshSqliteDatabase(dbPath, this.dataRoot);
    this.db = handle.db;
    this.stmts = handle.stmts;
    this.reconcileSourceStorageDirectory();
    await runSeedDemoWorkspace({
      runWriteTransaction: (fn) => this.runWriteTransaction(fn),
      requireStatements: () => this.requireStatements(),
      ingestBufferInternal: (pid, name, buf, sample) => ingestBufferImpl(this.getIngestionHost(), pid, name, buf, sample),
    });
    this.initialized = true;
  }

  private openExistingDatabase(dbPath: string, readOnly = false): void {
    const handle = openExistingSqliteDatabase(dbPath, readOnly);
    this.db = handle.db;
    this.stmts = handle.stmts;
    try {
      runValidatePersistedMetadataOnStartup(
        this.db,
        this.stmts,
        this.maxManifestBytes,
        () => this.getPersistedMetadataBytes(),
      );
      this.reconcileSourceStorageDirectory();
    } catch (error) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
      this.stmts = null;
      throw error;
    }
  }

  static verifyLegacyWorkspaceDryRun(projectRoot: string, maxManifestBytes = MAX_WORKSPACE_MANIFEST_BYTES): void {
    runVerifyLegacyWorkspaceDryRun(projectRoot, maxManifestBytes);
  }

  private requireStatements(): PreparedStatements {
    if (!this.db || !this.stmts) {
      throw new Error('Project repository is not initialized');
    }
    return this.stmts;
  }

  private ensureDatabaseOpenForWrite(): void {
    if (this.db && this.stmts) return;
    ensureWritableDataRoot(this.dataRoot);
    const dbPath = this.getDatabasePath();
    if (probePrivateDatabaseExists(dbPath)) {
      this.openExistingDatabase(dbPath);
    } else if (existsSync(path.join(this.dataRoot, LEGACY_MANIFEST_FILENAME))) {
      throw new Error('Legacy workspace requires async ensureInitialized() before writing');
    } else {
      const handle = createFreshSqliteDatabase(dbPath, this.dataRoot);
      this.db = handle.db;
      this.stmts = handle.stmts;
      this.reconcileSourceStorageDirectory();
    }
    this.initialized = true;
  }

  private runWriteTransaction<T>(fn: () => T, onPostCommitUncertain?: () => void): T {
    this.assertWritable();
    if (!this.db) this.ensureDatabaseOpenForWrite();
    if (!this.db) throw new Error('Project repository is not initialized');
    if (this.persistenceUncertain) throw new Error('PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED');
    return runSqliteWriteTransaction(
      {
        db: this.db,
        stmts: this.stmts,
        dbPath: this.getDatabasePath(),
        maxManifestBytes: this.maxManifestBytes,
        getPersistedMetadataBytes: () => this.getPersistedMetadataBytes(),
        fault: this.fault,
        markPersistenceUncertain: () => { this.persistenceUncertain = true; },
        clearDerivedCache: () => { this.derivedArchetypeCache.clear(); },
      },
      fn,
      onPostCommitUncertain,
    );
  }

  private resetUninitializedState(): void {
    if (this.db) {
      try { this.db.close(); } catch { /* ignore */ }
      this.db = null;
    }
    this.stmts = null;
    this.derivedArchetypeCache.clear();
    this.activeBlobBytes = 0;
    this.activeFileCount = 0;
    this.retainedLegacyBlobBytes = 0;
    this.retainedLegacyBlobCount = 0;
    this.unreferencedBlobBytes = 0;
    this.unreferencedBlobCount = 0;
    this.accountingReliable = false;
    this.accountingUnreliableReason = null;
    this.initialized = false;
  }

  private assertWritable(): void {
    if (this.isReadOnly) {
      throw new Error('REPOSITORY_READ_ONLY: Bu depo salt okunur kipte açıldı; yazma işlemleri engellendi.');
    }
    assertProjectRepositoryWritable(this);
  }

  getPersistedMetadataBytes(): number {
    if (!this.stmts) return 0;
    const row = this.stmts.getPersistedMetadataBytes.get() as DbRow | undefined;
    return Number(row?.total_bytes ?? 0);
  }

  /**
   * Returns a path-free aggregate view of physical regular `.blob` byte accounting and logical
   * active file count for this repository instance.
   */
  getSourceStorageAccounting(): SourceStorageAccountingSnapshot {
    const totalAccountedBytes = this.activeBlobBytes + this.retainedLegacyBlobBytes + this.unreferencedBlobBytes;
    const reliable = this.initialized && this.accountingReliable && !this.persistenceUncertain;
    const unreliableReason: SourceStorageAccountingUnreliableReason | null = !this.initialized
      ? 'REPOSITORY_NOT_INITIALIZED'
      : this.persistenceUncertain
        ? 'PERSISTENCE_STATE_UNCERTAIN'
        : this.accountingUnreliableReason;
    return {
      activeBytes: this.activeBlobBytes,
      retainedLegacyBytes: this.retainedLegacyBlobBytes,
      unreferencedBytes: this.unreferencedBlobBytes,
      totalAccountedBytes,
      activeFileCount: this.activeFileCount,
      retainedLegacyBlobCount: this.retainedLegacyBlobCount,
      unreferencedBlobCount: this.unreferencedBlobCount,
      maxStoredFiles: this.maxStoredFiles,
      maxStoredBytes: this.maxStoredBytes,
      reliable,
      unreliableReason,
      writerConcurrencyModel: 'single-process-single-repository-instance',
    };
  }

  /**
   * Non-destructively reconciles unified source artifact `.blob` file lengths against the
   * repository's persisted SQLite metadata without modifying historical files.
   */
  reconcileSourceStorageAccounting(): SourceStorageAccountingSnapshot {
    if (this.initialized) this.reconcileSourceStorageDirectory();
    return this.getSourceStorageAccounting();
  }

  private getSourceStorageDirectories(): string[] {
    const dirs = new Set<string>();
    if (this.primaryArtifactStore) dirs.add(path.join(this.primaryArtifactStore.getRoot(), 'objects', 'source'));
    if (this.fallbackArtifactStore) dirs.add(path.join(this.fallbackArtifactStore.getRoot(), 'objects', 'source'));
    if (dirs.size === 0) dirs.add(path.join(this.dataRoot, 'artifacts-v1', 'objects', 'source'));
    return [...dirs];
  }

  private reconcileSourceStorageDirectory(): void {
    const result = reconcileSourceStorageDirectoryImpl(this.stmts, this.getSourceStorageDirectories());
    if (!('activeBlobBytes' in result)) {
      this.accountingReliable = result.accountingReliable;
      this.accountingUnreliableReason = result.accountingUnreliableReason;
      return;
    }
    this.activeBlobBytes = result.activeBlobBytes;
    this.activeFileCount = result.activeFileCount;
    this.retainedLegacyBlobBytes = result.retainedLegacyBlobBytes;
    this.retainedLegacyBlobCount = result.retainedLegacyBlobCount;
    this.unreferencedBlobBytes = result.unreferencedBlobBytes;
    this.unreferencedBlobCount = result.unreferencedBlobCount;
    this.accountingReliable = result.accountingReliable;
    this.accountingUnreliableReason = result.accountingUnreliableReason;
  }

  private assertWorkspaceQuota(incomingBytes: number): void {
    assertWorkspaceQuotaImpl(
      {
        persistenceUncertain: this.persistenceUncertain,
        accountingReliable: this.accountingReliable,
        accountingUnreliableReason: this.accountingUnreliableReason,
        activeFileCount: this.activeFileCount,
        activeBlobBytes: this.activeBlobBytes,
        retainedLegacyBlobBytes: this.retainedLegacyBlobBytes,
        unreferencedBlobBytes: this.unreferencedBlobBytes,
        maxStoredFiles: this.maxStoredFiles,
        maxStoredBytes: this.maxStoredBytes,
        onOverflow: () => {
          this.accountingReliable = false;
          this.accountingUnreliableReason = 'STORAGE_ACCOUNTING_OVERFLOW';
        },
      },
      incomingBytes,
    );
  }

  private async serializeAdmission<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const prior = this.admissionQueue;
    this.admissionQueue = prior.then(() => next);
    await prior;
    try { return await operation(); } finally { release(); }
  }

  listProjects(): ProjectRecord[] {
    if (!this.db || !this.stmts) return [];
    const rows = this.stmts.listProjects.all() as DbRow[];
    const projects = rows.map((row) => JSON.parse(String(row.record_json)) as ProjectRecord);
    if (this.uncertainHiddenProjectIds.size === 0) return projects;
    return projects.filter((p) => !this.uncertainHiddenProjectIds.has(p.projectId));
  }

  hasProject(projectId: string): boolean {
    if (!this.stmts || this.uncertainHiddenProjectIds.has(projectId)) return false;
    return Boolean(this.stmts.getProject.get(projectId));
  }

  getProject(projectId: string): ProjectRecord | undefined {
    if (!this.stmts || this.uncertainHiddenProjectIds.has(projectId)) return undefined;
    const row = this.stmts.getProject.get(projectId) as DbRow | undefined;
    return row ? (JSON.parse(String(row.record_json)) as ProjectRecord) : undefined;
  }

  private getDerivedArchetypesForReport(report: IdmlInspectionReport): LayoutArchetype[] {
    const cached = this.derivedArchetypeCache.get(report.fileId);
    if (cached && cached.sha256 === report.sha256) return cached.archetypes;
    const archetypes = deriveArchetypesFromIdml(report);
    this.derivedArchetypeCache.set(report.fileId, { sha256: report.sha256, archetypes });
    return archetypes;
  }

  private getDesignDnaState(projectId: string): PersistedProjectDesignDnaState | undefined {
    if (!this.stmts || this.uncertainHiddenProjectIds.has(projectId)) return undefined;
    const row = this.stmts.getDesignDnaState.get(projectId) as DbRow | undefined;
    if (row?.state_json == null) return undefined;
    return JSON.parse(String(row.state_json)) as PersistedProjectDesignDnaState;
  }

  private shouldAutoExtractDesignDna(
    projectId: string,
    isSampleData: boolean,
    report: IdmlInspectionReport,
  ): boolean {
    if (isSampleData) return false;
    const ownerProject = this.getProject(projectId);
    if (!ownerProject || ownerProject.isSampleData) return false;
    return report.spreads.some((spread) => spread.spreadType === 'document-spread');
  }

  private runAutoDesignDnaExtraction(
    projectId: string,
    isSampleData: boolean,
    report: IdmlInspectionReport,
  ): AutoDesignDnaExtractionStatus {
    if (!this.shouldAutoExtractDesignDna(projectId, isSampleData, report)) {
      return { status: 'skipped' };
    }
    try {
      const extracted = this.extractDesignDna(projectId);
      return { status: 'completed', stateVersion: extracted.designDna.stateVersion };
    } catch (extractionError) {
      return {
        status: 'failed',
        retryable: !this.persistenceUncertain,
        error: (extractionError as Error).message,
      };
    }
  }

  getProjectArchetypes(projectId: string): LayoutArchetype[] {
    if (!this.stmts || this.uncertainHiddenProjectIds.has(projectId)) return [];
    const profileRow = this.stmts.getDesignProfile.get(projectId) as DbRow | undefined;
    if (!profileRow) return [];
    const designProfile = JSON.parse(String(profileRow.profile_json)) as DesignProfile;
    if (this.getDesignDnaState(projectId)) return designProfile.archetypes;
    const derived: LayoutArchetype[] = [];
    for (const row of this.stmts.listIdmlReportsByProject.all(projectId) as DbRow[]) {
      derived.push(...this.getDerivedArchetypesForReport(JSON.parse(String(row.report_json)) as IdmlInspectionReport));
    }
    return [...designProfile.archetypes, ...derived];
  }

  getProjectOverview(projectId: string): {
    project: ProjectRecord;
    files: UploadedFileRecord[];
    issuePlans: VersionedIssuePlan[];
    counts: { idmlReports: number; articles: number; compositions: number };
  } | null {
    const project = this.getProject(projectId);
    if (!project || !this.stmts) return null;
    const files = (this.stmts.listFilesByProject.all(projectId) as DbRow[]).map((row) => JSON.parse(String(row.record_json)) as UploadedFileRecord);
    const issuePlans = (this.stmts.listIssuePlansByProject.all(projectId) as DbRow[]).map((row) => JSON.parse(String(row.plan_json)) as VersionedIssuePlan);
    const idmlReports = Number((this.stmts.countIdmlReportsByProject.get(projectId) as DbRow | undefined)?.count ?? 0);
    const articles = Number((this.stmts.countArticlesByProject.get(projectId) as DbRow | undefined)?.count ?? 0);
    const compositions = this.uncertainCompositionOverrides.size > 0
      ? this.listIssueCompositions(projectId).length
      : Number((this.stmts.countIssueCompositionsByProject.get(projectId) as DbRow | undefined)?.count ?? 0);
    return { project, files, issuePlans, counts: { idmlReports, articles, compositions } };
  }

  /** Read only the metadata needed by scoped query clients from an initialized owner. */
  getProjectMetadataSummary(projectId: string) {
    if (!this.initialized || !this.stmts) return null;
    const projectRow = this.stmts.getProject.get(projectId) as DbRow | undefined;
    if (!projectRow) return null;
    const project = JSON.parse(String(projectRow.record_json)) as ProjectRecord;
    const fileCount = Number((this.stmts.countFilesByProject.get(projectId) as DbRow | undefined)?.count ?? 0);
    const issuePlanCount = Number((this.stmts.countIssuePlansByProject.get(projectId) as DbRow | undefined)?.count ?? 0);
    return {
      projectId: project.projectId,
      name: project.name,
      publicationTitle: project.publicationTitle,
      createdAt: project.createdAt,
      isSampleData: project.isSampleData,
      fileCount,
      issuePlanCount,
    };
  }

  createProject(input: { name: string; publicationTitle: string; issnOrCode?: string }): ProjectRecord {
    this.assertWritable();
    const { record, emptyCleanProfile, initialPlan } = buildNewProjectSeedRecords(input);
    this.runWriteTransaction(
      () => {
        const stmts = this.requireStatements();
        stmts.insertProject.run(record.projectId, record.createdAt, JSON.stringify(record));
        stmts.upsertDesignProfile.run(record.projectId, JSON.stringify(emptyCleanProfile));
        stmts.upsertIssuePlan.run(initialPlan.planId, initialPlan.projectId, initialPlan.version, JSON.stringify(initialPlan));
      },
      () => { this.uncertainHiddenProjectIds.add(record.projectId); },
    );
    return record;
  }

  getWorkspaceSnapshot(projectId: string): ProjectWorkspaceSnapshot | null {
    if (!this.stmts) return null;
    return buildSqliteWorkspaceSnapshot(
      {
        stmts: this.stmts,
        listIssueCompositions: (id) => this.listIssueCompositions(id),
        getDesignDnaState: (id) => this.getDesignDnaState(id),
        getDerivedArchetypesForReport: (report) => this.getDerivedArchetypesForReport(report),
      },
      projectId,
    );
  }

  async ingestPublishedSource(request: IngestPublishedSourceRequest): Promise<IngestSourceResult> {
    const ingest = async () => {
      this.assertWritable();
      if (!this.initialized && !this.initializing) await this.ensureInitialized();
      return ingestPublishedSourceImpl(
        this.getIngestionHost(),
        request.projectId,
        request.originalName,
        request.artifact,
        request.isSampleData,
        request.source,
      );
    };
    if (this.isReadOnly) return ingest();
    return withProjectWriterOperation(this, ingest);
  }

  private getIngestionHost(): SqliteIngestionHost {
    return {
      assertWritable: () => this.assertWritable(),
      requireStatements: () => this.requireStatements(),
      resolveArtifactStoreForId: (artifactId) => this.resolveArtifactStoreForId(artifactId),
      runWriteTransaction: (fn) => this.runWriteTransaction(fn),
      recordActiveBlob: (sizeBytes) => {
        this.activeBlobBytes += sizeBytes;
        this.activeFileCount += 1;
      },
      persistMetadataOnlyFile: (record) => this.persistMetadataOnlyFile(record),
      publishAndPersistAcceptedSource: (params) => this.publishAndPersistAcceptedSource(params),
      runAutoDesignDnaExtraction: (projectId, isSampleData, report) =>
        this.runAutoDesignDnaExtraction(projectId, isSampleData, report),
      sanitizeFilename,
    };
  }

  private persistMetadataOnlyFile(record: UploadedFileRecord): void {
    this.runWriteTransaction(() => {
      const s = this.requireStatements();
      s.insertFile.run(
        record.fileId,
        record.projectId,
        null,
        record.sha256,
        record.sizeBytes,
        record.kind,
        JSON.stringify(record),
      );
    });
  }

  private persistAcceptedSourceRow(
    record: UploadedFileRecord,
    artifactId: string,
    extras?: PublishAcceptedSourceParams['extras'],
  ): void {
    this.runWriteTransaction(() => {
      const s = this.requireStatements();
      s.insertFile.run(record.fileId, record.projectId, artifactId, record.sha256, record.sizeBytes, record.kind, JSON.stringify(record));
      if (extras?.idmlReport) {
        s.insertIdmlReport.run(record.fileId, extras.idmlReport.sha256, JSON.stringify(extras.idmlReport));
      }
      if (extras?.article) {
        s.insertArticle.run(extras.article.articleId, extras.article.sourceFileId, extras.article.sourceSha256, JSON.stringify(extras.article));
      }
    });
  }

  private async cleanupFailedSourcePublish(
    artifactStore: LocalArtifactStore,
    artifactId: string,
    sizeBytes: number,
  ): Promise<void> {
    if (this.persistenceUncertain) {
      this.unreferencedBlobBytes += sizeBytes;
      this.unreferencedBlobCount += 1;
      return;
    }
    const cleanup = await artifactStore.discardUnreferencedSource(artifactId, () => this.fault?.('blob-cleanup'));
    if (!cleanup.unlinked) {
      this.unreferencedBlobBytes += cleanup.retainedBytes;
      this.unreferencedBlobCount += 1;
    }
  }

  private async publishAndPersistAcceptedSource(
    params: PublishAcceptedSourceParams,
  ): Promise<NativeArtifactMetadata> {
    return this.serializeAdmission(async () => {
      const { projectId, record, input, extras, targetArtifactStore } = params;
      this.assertWorkspaceQuota(record.sizeBytes);
      const artifactStore = targetArtifactStore ?? (await this.ensureArtifactStoreLoaded());
      if (!artifactStore.isLoaded) await artifactStore.load();
      const artifact = 'bytes' in input
        ? await artifactStore.putSource({ projectId, bytes: input.bytes })
        : await artifactStore.putSource({ projectId, sourceFilePath: input.sourceFilePath });
      if (artifact.sha256 !== record.sha256 || artifact.sizeBytes !== record.sizeBytes) {
        await artifactStore.discardUnreferencedSource(artifact.artifactId);
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      try {
        this.persistAcceptedSourceRow(record, artifact.artifactId, extras);
      } catch (error) {
        await this.cleanupFailedSourcePublish(artifactStore, artifact.artifactId, record.sizeBytes);
        throw error;
      }
      this.activeBlobBytes += record.sizeBytes;
      this.activeFileCount += 1;
      return artifact;
    });
  }

  async ingestFilePath(request: IngestFilePathRequest): Promise<IngestSourceResult> {
    this.assertWritable();
    if (!this.initialized) await this.ensureInitialized();
    return ingestFilePathImpl(
      this.getIngestionHost(),
      request.projectId,
      request.originalName,
      request.sourceFilePath,
      request.isSampleData,
      request.targetArtifactStore,
    );
  }

  async ingestBuffer(
    projectId: string,
    originalName: string,
    buffer: Buffer,
    isSampleData: boolean,
  ): Promise<IngestSourceResult> {
    const ingest = async () => {
      this.assertWritable();
      if (!this.initialized) await this.ensureInitialized();
      return this.ingestBufferInternal(projectId, originalName, buffer, isSampleData);
    };
    if (this.isReadOnly) return ingest();
    return withProjectWriterOperation(this, ingest);
  }

  private async ingestBufferInternal(
    projectId: string,
    originalName: string,
    buffer: Buffer,
    isSampleData: boolean,
  ): Promise<IngestSourceResult> {
    return ingestBufferImpl(this.getIngestionHost(), projectId, originalName, buffer, isSampleData);
  }

  getFile(fileId: string): UploadedFileRecord | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.getFile.get(fileId) as DbRow | undefined;
    return row ? (JSON.parse(String(row.record_json)) as UploadedFileRecord) : undefined;
  }

  getFileArtifactId(fileId: string): string | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.getFile.get(fileId) as DbRow | undefined;
    return row?.artifact_id != null ? String(row.artifact_id) : undefined;
  }

  getFileBuffer(fileId: string): Buffer | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.getFile.get(fileId) as DbRow | undefined;
    return readVerifiedSourceBufferSync(row, (id) => this.resolveArtifactStoreForId(id), fileId);
  }

  async readFileBuffer(fileId: string): Promise<Buffer | undefined> {
    if (!this.stmts) return undefined;
    const row = this.stmts.getFile.get(fileId) as DbRow | undefined;
    return readVerifiedSourceBufferAsync(row, (id) => this.resolveArtifactStoreForId(id), fileId);
  }

  async verifyAllSourceIntegrity(): Promise<void> {
    await verifyAllSqliteSources(this.requireStatements(), (id) => this.resolveArtifactStoreForId(id));
  }

  getIdmlReport(fileId: string): IdmlInspectionReport | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.getIdmlReport.get(fileId) as DbRow | undefined;
    return row ? (JSON.parse(String(row.report_json)) as IdmlInspectionReport) : undefined;
  }

  getArticleByFileId(fileId: string): StructuredArticle | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.getArticleByFileId.get(fileId) as DbRow | undefined;
    return row ? (JSON.parse(String(row.article_json)) as StructuredArticle) : undefined;
  }

  getArticle(articleId: string): StructuredArticle | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.getArticle.get(articleId) as DbRow | undefined;
    return row ? (JSON.parse(String(row.article_json)) as StructuredArticle) : undefined;
  }

  getIssuePlan(planId: string): VersionedIssuePlan | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.getIssuePlan.get(planId) as DbRow | undefined;
    return row ? (JSON.parse(String(row.plan_json)) as VersionedIssuePlan) : undefined;
  }

  getIssueComposition(compositionId: string): IssueCompositionRecord | undefined {
    if (this.uncertainCompositionOverrides.has(compositionId)) {
      return this.uncertainCompositionOverrides.get(compositionId);
    }
    if (!this.stmts) return undefined;
    const row = this.stmts.getIssueComposition.get(compositionId) as DbRow | undefined;
    return row ? (JSON.parse(String(row.record_json)) as IssueCompositionRecord) : undefined;
  }

  listIssueCompositions(projectId: string): IssueCompositionRecord[] {
    if (!this.stmts) return [];
    const rows = this.stmts.listIssueCompositionsByProject.all(projectId) as DbRow[];
    const list = rows.map((row) => JSON.parse(String(row.record_json)) as IssueCompositionRecord);
    if (this.uncertainCompositionOverrides.size === 0) return list;
    return list
      .map((item) => (this.uncertainCompositionOverrides.has(item.compositionId) ? this.uncertainCompositionOverrides.get(item.compositionId) : item))
      .filter((item): item is IssueCompositionRecord => item !== undefined);
  }

  findCompositionByRequestDigest(projectId: string, requestDigest: string): IssueCompositionRecord | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.findCompositionByRequestDigest.get(projectId, requestDigest) as DbRow | undefined;
    if (!row) return undefined;
    const record = JSON.parse(String(row.record_json)) as IssueCompositionRecord;
    return this.uncertainCompositionOverrides.has(record.compositionId)
      ? this.uncertainCompositionOverrides.get(record.compositionId)
      : record;
  }

  findCompositionByJobId(jobId: string): IssueCompositionRecord | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.findCompositionByJobId.get(jobId) as DbRow | undefined;
    if (!row) return undefined;
    const record = JSON.parse(String(row.record_json)) as IssueCompositionRecord;
    return this.uncertainCompositionOverrides.has(record.compositionId)
      ? this.uncertainCompositionOverrides.get(record.compositionId)
      : record;
  }

  saveIssueComposition(record: IssueCompositionRecord): void {
    this.assertWritable();
    this.requireStatements();
    const validated = validateSqliteIssueCompositionWrite(
      {
        getProject: (id) => this.getProject(id),
        getFile: (id) => this.getFile(id),
        getArticle: (id) => this.getArticle(id),
        getIssuePlan: (id) => this.getIssuePlan(id),
        getIssueComposition: (id) => this.getIssueComposition(id),
        findCompositionByJobId: (id) => this.findCompositionByJobId(id),
        findCompositionByRequestDigest: (pid, digest) => this.findCompositionByRequestDigest(pid, digest),
      },
      record,
    );
    if (validated.action === 'noop') return;
    const { parsed, existing } = validated;
    this.runWriteTransaction(
      () => {
        this.requireStatements().upsertIssueComposition.run(
          parsed.compositionId,
          parsed.projectId,
          parsed.jobId,
          parsed.requestDigest,
          JSON.stringify(parsed),
        );
      },
      () => { this.uncertainCompositionOverrides.set(parsed.compositionId, existing); },
    );
  }

  listIssuePlanTransitions(planId: string): IssuePlanTransitionAuditRecord[] {
    if (!this.stmts) return [];
    const rows = this.stmts.listIssuePlanTransitionsByPlan.all(planId) as DbRow[];
    return rows.map((row) => JSON.parse(String(row.record_json)) as IssuePlanTransitionAuditRecord);
  }

  saveIssuePlan(plan: VersionedIssuePlan, transitionRecord?: IssuePlanTransitionAuditRecord): void {
    this.assertWritable();
    const existing = this.getIssuePlan(plan.planId);
    const { parsed, parsedTransition } = validateSqliteIssuePlanWrite(existing, plan, transitionRecord);
    this.runWriteTransaction(() => {
      const stmts = this.requireStatements();
      stmts.upsertIssuePlan.run(parsed.planId, parsed.projectId, parsed.version, JSON.stringify(parsed));
      if (parsedTransition) {
        stmts.insertIssuePlanTransition.run(
          parsedTransition.transitionId,
          parsedTransition.planId,
          parsedTransition.projectId,
          JSON.stringify(parsedTransition),
        );
      }
    });
  }

  getValidationContextForProject(projectId: string) {
    const snap = this.getWorkspaceSnapshot(projectId);
    if (!snap) throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
    return {
      knownArticleIds: new Set(snap.articles.map((a) => a.articleId)),
      knownArchetypeIds: new Set(snap.archetypes.map((a) => a.archetypeId)),
      inspectedIdmlByFileId: new Map(Object.entries(snap.idmlReports)),
    };
  }

  private getDesignProfileRecord(projectId: string): DesignProfile | undefined {
    const row = this.requireStatements().getDesignProfile.get(projectId) as DbRow | undefined;
    return row ? (JSON.parse(String(row.profile_json)) as DesignProfile) : undefined;
  }

  private buildDesignStateReadView(projectId: string, includeProjectAssets = false): DesignStateReadView {
    return buildSqliteDesignStateReadView(
      {
        ready: this.initialized && this.db !== null,
        stmts: this.stmts,
        getProject: (id) => this.getProject(id),
        getDesignProfileRecord: (id) => this.getDesignProfileRecord(id),
        getDesignDnaState: (id) => this.getDesignDnaState(id),
        getFileBuffer: (id) => this.getFileBuffer(id),
      },
      projectId,
      includeProjectAssets,
    );
  }

  getDesignDnaSummary(projectId: string, eraId?: string): ProjectDesignDnaSummary | null {
    return getProjectDesignDnaSummaryView(this.buildDesignStateReadView(projectId), projectId, eraId);
  }

  /** Returns an era projection from one captured Design DNA state. */
  getDesignDnaProjection(projectId: string, eraId?: string): {
    eraFound: boolean;
    designDna: ProjectDesignDnaSummary | null;
    designProfile: DesignProfile | null;
  } | null {
    return getProjectDesignDnaProjectionView(this.buildDesignStateReadView(projectId), projectId, eraId);
  }

  /** Strictly read-only: projects an era-scoped DesignProfile without mutating state.activeEraId or persisted profile. */
  getDesignProfileForEra(projectId: string, eraId?: string): DesignProfile | null {
    return getProjectDesignProfileForEraView(this.buildDesignStateReadView(projectId), projectId, eraId);
  }

  /** Strictly read-only: builds and validates a DesignDnaConstraintBundle without mutating state. */
  buildProjectDesignDnaBundle(projectId: string, eraId?: string): DesignDnaConstraintBundle | null {
    return buildProjectDesignDnaBundleView(this.buildDesignStateReadView(projectId), projectId, eraId);
  }

  extractDesignDna(
    projectId: string,
    options?: DesignDnaExtractionOptions,
  ): { designProfile: DesignProfile; designDna: ProjectDesignDnaSummary } {
    this.assertWritable();
    const { state, designProfile } = prepareDesignDnaExtraction(
      this.buildDesignStateReadView(projectId, true),
      projectId,
      options,
    );
    this.runWriteTransaction(() => {
      const s = this.requireStatements();
      s.upsertDesignDnaState.run(projectId, JSON.stringify(state));
      s.upsertDesignProfile.run(projectId, JSON.stringify(designProfile));
    });
    return { designProfile, designDna: buildProjectDesignDnaSummary(state) };
  }

  reviewDesignDnaRule(projectId: string, ruleId: string, input: DesignDnaReviewInput) {
    const { updatedRule, nextState, nextProfile } = prepareDesignDnaRuleReview(
      this.buildDesignStateReadView(projectId),
      projectId,
      ruleId,
      input,
    );
    this.runWriteTransaction(() => {
      const s = this.requireStatements();
      s.upsertDesignDnaState.run(projectId, JSON.stringify(nextState));
      s.upsertDesignProfile.run(projectId, JSON.stringify(nextProfile));
    });
    return { rule: updatedRule, ...buildDesignDnaReviewResponse(nextState, nextProfile, input.expectedEraId) };
  }

  reviewDesignDnaArchetype(projectId: string, archetypeId: string, input: DesignDnaReviewInput) {
    const { updatedArchetype, nextState, nextProfile } = prepareDesignDnaArchetypeReview(
      this.buildDesignStateReadView(projectId),
      projectId,
      archetypeId,
      input,
    );
    this.runWriteTransaction(() => {
      const s = this.requireStatements();
      s.upsertDesignDnaState.run(projectId, JSON.stringify(nextState));
      s.upsertDesignProfile.run(projectId, JSON.stringify(nextProfile));
    });
    return { archetype: updatedArchetype, ...buildDesignDnaReviewResponse(nextState, nextProfile, input.expectedEraId) };
  }

  recordDesignDnaOverride(
    projectId: string,
    input: DesignDnaOverrideInput,
  ): {
    trace: EditorialOverrideTrace;
    chainVerification: { valid: true; count: number } | { valid: false; error: string };
    designDna: ProjectDesignDnaSummary;
  } {
    this.assertWritable();
    const { nextState, trace, chainVerification } = prepareDesignDnaOverride(
      this.buildDesignStateReadView(projectId, true),
      projectId,
      input,
    );
    this.runWriteTransaction(() => {
      this.requireStatements().upsertDesignDnaState.run(projectId, JSON.stringify(nextState));
    });
    return { trace, chainVerification, designDna: buildProjectDesignDnaSummary(nextState, input.targetDesignEraId) };
  }
}

const defaultProjectRoot = process.env.FOLIOWEAVE_DATA_DIR
  ? path.join(path.resolve(process.env.FOLIOWEAVE_DATA_DIR), 'projects-v1')
  : process.env.NODE_TEST_CONTEXT
    ? path.join(os.tmpdir(), `folioweave-test-workspace-${process.pid}-${crypto.randomUUID()}`)
    : path.join(os.homedir(), '.local', 'share', 'folioweave', 'projects-v1');

export const projectRepository = new ProjectRepository(defaultProjectRoot);
