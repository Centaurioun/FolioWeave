import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  constants as fsConstants,
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  unlinkSync,
} from 'node:fs';
import {
  DesignProfile,
  IdmlInspectionReport,
  IssueCompositionRecord,
  IssueCompositionRecordSchema,
  IssueCompositionRecordV2Schema,
  IssuePlanTransitionAuditRecord,
  IssuePlanTransitionAuditRecordSchema,
  LegacyIssueCompositionRecordSchema,
  LayoutArchetype,
  NativeArtifactMetadata,
  ProjectRecord,
  SCHEMA_VERSION,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../../packages/contracts/src/index.ts';
import { deriveArchetypesFromIdml } from '../../packages/issue-planner/src/index.ts';
import {
  getSampleArchetypes,
  getSampleDesignProfile,
} from '../../packages/fixtures/src/index.ts';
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
  DEFAULT_MAX_WORKSPACE_STORED_BYTES,
  DEFAULT_MAX_WORKSPACE_STORED_FILES,
  LEGACY_MANIFEST_FILENAME,
  MAX_WORKSPACE_MANIFEST_BYTES,
  WORKSPACE_DB_FILENAME,
  WORKSPACE_SCHEMA_SQL,
  WORKSPACE_SCHEMA_VERSION,
  canAdvanceComposition,
  ensurePrivateMode,
  fsyncDirectorySync,
  prepareStatements,
  sameCompositionIdentity,
  validatePrivateDatabaseFile,
  type DbRow,
  type PreparedStatements,
} from './r06/sqlite-schema.ts';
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
  type SqliteIngestionHost,
} from './r06/sqlite-ingestion.ts';
import {
  assertWorkspaceQuotaImpl,
  reconcileSourceStorageDirectoryImpl,
} from './r06/sqlite-storage-accounting.ts';
import { LocalArtifactStore } from './artifact-store.ts';
import {
  ArchetypeLibraryStore,
  EditorialOverrideTrace,
  type DesignDnaConstraintBundle,
} from '../../packages/design-dna/src/index.ts';
import {
  AutoDesignDnaExtractionStatus,
  PersistedProjectDesignDnaState,
  ProjectDesignDnaSummary,
  buildProjectDesignDnaSummary,
  extractProjectDesignDna,
  syncDesignProfileFromLibrary,
} from './design-dna-state.ts';
import { assertProjectRepositoryStoreRoot, assertProjectRepositoryWritable, isProjectRepositoryBound, withProjectWriterOperation } from './writer-authority.ts';

export { WORKSPACE_DB_FILENAME };

export interface ProjectWorkspaceSnapshot {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  issuePlans: VersionedIssuePlan[];
  issueCompositions: IssueCompositionRecord[];
  designProfile: DesignProfile;
  archetypes: LayoutArchetype[];
  designDna?: ProjectDesignDnaSummary;
}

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

export type SourceStorageAccountingUnreliableReason =
  | 'REPOSITORY_NOT_INITIALIZED'
  | 'PERSISTENCE_STATE_UNCERTAIN'
  | 'SOURCE_STORAGE_DIRECTORY_UNREADABLE'
  | 'SOURCE_STORAGE_ENTRY_STAT_FAILED'
  | 'UNEXPECTED_SYMLINK_IN_SOURCE_STORAGE'
  | 'UNEXPECTED_NON_REGULAR_ENTRY_IN_SOURCE_STORAGE'
  | 'UNEXPECTED_NON_BLOB_ENTRY_IN_SOURCE_STORAGE'
  | 'HARD_LINKED_SOURCE_BLOB_DETECTED'
  | 'DUPLICATE_INODE_SOURCE_BLOB_DETECTED'
  | 'INVALID_SOURCE_BLOB_SIZE_METADATA'
  | 'ACTIVE_BLOB_METADATA_INCONSISTENCY'
  | 'ACTIVE_BLOB_MISSING_ON_DISK'
  | 'RETAINED_LEGACY_BLOB_SIZE_MISMATCH'
  | 'MANIFEST_ACTIVE_BLOB_STATE_MISMATCH'
  | 'STORAGE_ACCOUNTING_OVERFLOW';

export interface SourceStorageAccountingSnapshot {
  /** Regular .blob bytes belonging to active, accessible source records. */
  activeBytes: number;
  /** Regular .blob bytes belonging to manifest-linked rejected/unsupported legacy records. */
  retainedLegacyBytes: number;
  /** Regular .blob bytes not linked to any active record (orphans, failed cleanup, uncertain durability). */
  unreferencedBytes: number;
  /** Sum of all accounted physical regular .blob file lengths contributing to maxStoredBytes admission. */
  totalAccountedBytes: number;
  /** Logical count of active accessible stored source files (governs maxStoredFiles). */
  activeFileCount: number;
  /** Count of manifest-linked retained legacy .blob files on disk. */
  retainedLegacyBlobCount: number;
  /** Count of unreferenced or uncertain-outcome .blob files accounted on disk. */
  unreferencedBlobCount: number;
  maxStoredFiles: number;
  maxStoredBytes: number;
  reliable: boolean;
  unreliableReason: SourceStorageAccountingUnreliableReason | null;
  writerConcurrencyModel: 'single-process-single-repository-instance';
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
    if (!path.isAbsolute(dataRoot)) throw new Error('Project data root must be absolute');
    this.dataRoot = path.resolve(dataRoot);
    let mergedOptions: ProjectRepositoryOptions;
    if (typeof faultOrOptions === 'function') {
      this.fault = faultOrOptions;
      mergedOptions = options;
    } else {
      mergedOptions = { ...faultOrOptions, ...options };
      this.fault = mergedOptions.fault;
    }
    this.accessModeValue = mergedOptions.accessMode ?? 'read-write';
    if (mergedOptions.artifactStore) {
      this.primaryArtifactStore = mergedOptions.artifactStore;
    }
    this.maxStoredFiles = mergedOptions.maxStoredFiles ?? DEFAULT_MAX_WORKSPACE_STORED_FILES;
    this.maxStoredBytes = mergedOptions.maxStoredBytes ?? DEFAULT_MAX_WORKSPACE_STORED_BYTES;
    if (
      mergedOptions.maxManifestBytes !== undefined &&
      (!Number.isSafeInteger(mergedOptions.maxManifestBytes) ||
        mergedOptions.maxManifestBytes <= 0 ||
        mergedOptions.maxManifestBytes > MAX_WORKSPACE_MANIFEST_BYTES)
    ) {
      throw new Error(
        `Invalid maxManifestBytes limit: must be a positive integer <= ${MAX_WORKSPACE_MANIFEST_BYTES}`,
      );
    }
    this.maxManifestBytes = mergedOptions.maxManifestBytes ?? MAX_WORKSPACE_MANIFEST_BYTES;
  }

  get accessMode(): ProjectRepositoryAccessMode {
    return this.accessModeValue;
  }

  get isReadOnly(): boolean {
    return this.accessModeValue === 'read-only';
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  getDataRoot(): string {
    return this.dataRoot;
  }

  getDatabasePath(): string {
    return path.join(this.dataRoot, WORKSPACE_DB_FILENAME);
  }

  /** Internal authority binding target; this path does not itself grant write access. */
  writerAuthorityDataRoot(): string { return this.dataRoot; }

  attachArtifactStore(store: LocalArtifactStore): void {
    if (this.primaryArtifactStore === store) return;
    if (this.initialized && this.primaryArtifactStore && !this.fallbackArtifactStore) {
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
      if (path.resolve(root) !== this.dataRoot) throw new Error('Project data root cannot change after repository initialization');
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
    if (unbound && !existsSync(this.getDatabasePath()) && !existsSync(path.join(this.dataRoot, LEGACY_MANIFEST_FILENAME))) {
      throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
    }
    this.initializing = true;
    this.initializationPromise = this.initializeWorkspace(this.isReadOnly || unbound).finally(() => {
      this.initializing = false;
      if (!this.initialized) {
        this.initializationPromise = null;
      }
    });
    return this.initializationPromise;
  }

  checkpoint(): void {
    if (!this.db || this.isReadOnly) return;
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const dbPath = this.getDatabasePath();
    ensurePrivateMode(dbPath);
    ensurePrivateMode(`${dbPath}-wal`);
    ensurePrivateMode(`${dbPath}-shm`);
  }

  close(): void {
    if (!this.db) return;
    if (!this.isReadOnly) {
      try {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Best-effort checkpoint during close.
      }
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
    if (loadedNow && this.initialized && this.stmts) {
      this.reconcileSourceStorageDirectory();
    }
    return this.primaryArtifactStore;
  }

  private async ensureExistingArtifactStoreIfPresent(readOnly = false): Promise<void> {
    if (this.primaryArtifactStore && !this.primaryArtifactStore.isLoaded) {
      await this.primaryArtifactStore.load({ readOnly });
    }
    const embeddedRoot = path.join(this.dataRoot, 'artifacts-v1');
    if (existsSync(embeddedRoot)) {
      if (!this.primaryArtifactStore) {
        this.primaryArtifactStore = new LocalArtifactStore(embeddedRoot);
        await this.primaryArtifactStore.load({ readOnly });
      } else if (this.primaryArtifactStore.getRoot() !== embeddedRoot && !this.fallbackArtifactStore) {
        this.fallbackArtifactStore = new LocalArtifactStore(embeddedRoot);
        await this.fallbackArtifactStore.load({ readOnly });
      }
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
      this.requireExistingPrivateDirectory(this.dataRoot, 'project persistence root');
    } else {
      this.assertWritable();
      mkdirSync(this.dataRoot, { recursive: true, mode: 0o700 });
      const rootStat = lstatSync(this.dataRoot);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        throw new Error('Unsafe project persistence root');
      }
      if ((rootStat.mode & 0o077) !== 0) chmodSync(this.dataRoot, 0o700);
    }

    const dbPath = this.getDatabasePath();
    const legacyManifestPath = path.join(this.dataRoot, LEGACY_MANIFEST_FILENAME);

    let dbExists = false;
    try {
      validatePrivateDatabaseFile(dbPath);
      dbExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (readOnly) this.resetUninitializedState();
        throw error;
      }
    }

    if (dbExists) {
      try {
        await this.ensureExistingArtifactStoreIfPresent(readOnly);
        this.openExistingDatabase(dbPath, readOnly);
        this.initialized = true;
        return;
      } catch (error) {
        if (readOnly) this.resetUninitializedState();
        throw error;
      }
    }

    let legacyExists = false;
    try {
      lstatSync(legacyManifestPath);
      legacyExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        if (readOnly) this.resetUninitializedState();
        throw error;
      }
    }

    if (readOnly) {
      this.resetUninitializedState();
      if (legacyExists) {
        throw new Error(
          `Legacy project workspace manifest (${LEGACY_MANIFEST_FILENAME}) cannot be migrated or read during read-only initialization; start the application once first.`,
        );
      }
      throw new WorkspaceNotInitializedError(
        `WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (${WORKSPACE_DB_FILENAME} database is missing); start the application once before launching MCP.`,
      );
    }

    if (legacyExists) {
      await this.migrateLegacyWorkspace(legacyManifestPath, dbPath);
      this.openExistingDatabase(dbPath, false);
      this.initialized = true;
      return;
    }

    await this.ensureArtifactStoreLoaded();
    this.createFreshDatabase(dbPath);
    this.reconcileSourceStorageDirectory();
    await this.seedDemoWorkspace();
    this.initialized = true;
  }

  private openExistingDatabase(dbPath: string, readOnly = false): void {
    validatePrivateDatabaseFile(dbPath);
    const hasWal = existsSync(`${dbPath}-wal`);
    const db = readOnly
      ? hasWal
        ? new DatabaseSync(dbPath, { readOnly: true })
        : new DatabaseSync(`${pathToFileURL(dbPath).href}?mode=ro&immutable=1`, { readOnly: true })
      : new DatabaseSync(dbPath);
    try {
      if (readOnly) {
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      } else {
        db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
        const modeRow = db.prepare('PRAGMA journal_mode').get() as DbRow | undefined;
        if (String(modeRow?.journal_mode ?? '').toLowerCase() !== 'wal') {
          db.exec('PRAGMA journal_mode = WAL;');
          ensurePrivateMode(dbPath);
          ensurePrivateMode(`${dbPath}-wal`);
          ensurePrivateMode(`${dbPath}-shm`);
        }
      }
      const versionRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as DbRow | undefined;
      if (!versionRow || String(versionRow.value) !== WORKSPACE_SCHEMA_VERSION) {
        throw new Error('Invalid project workspace database schema version');
      }
      if (!readOnly) {
        db.exec(
          'CREATE TABLE IF NOT EXISTS design_dna_states (project_id TEXT PRIMARY KEY REFERENCES projects(project_id), state_json TEXT NOT NULL);',
        );
        db.exec(
          'CREATE TABLE IF NOT EXISTS issue_plan_transitions (transition_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES issue_plans(plan_id), project_id TEXT NOT NULL REFERENCES projects(project_id), record_json TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_issue_plan_transitions_plan_id ON issue_plan_transitions(plan_id);',
        );
      }
      this.db = db;
      this.stmts = this.prepareStatements(db);
      this.validatePersistedMetadataOnStartup();
      this.reconcileSourceStorageDirectory();
    } catch (error) {
      try { db.close(); } catch { /* ignore close error */ }
      this.db = null;
      this.stmts = null;
      throw error;
    }
  }

  private createFreshDatabase(dbPath: string): void {
    const fd = openSync(
      dbPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    closeSync(fd);
    chmodSync(dbPath, 0o600);

    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA journal_mode = WAL;');
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(WORKSPACE_SCHEMA_SQL);
        db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(WORKSPACE_SCHEMA_VERSION);
        db.exec('COMMIT;');
      } catch (error) {
        try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
        throw error;
      }
      ensurePrivateMode(dbPath);
      ensurePrivateMode(`${dbPath}-wal`);
      ensurePrivateMode(`${dbPath}-shm`);
      fsyncDirectorySync(this.dataRoot);
      this.db = db;
      this.stmts = this.prepareStatements(db);
    } catch (error) {
      try { db.close(); } catch { /* ignore */ }
      try { if (existsSync(dbPath)) unlinkSync(dbPath); } catch { /* ignore */ }
      this.db = null;
      this.stmts = null;
      throw error;
    }
  }

  private validatePersistedMetadataOnStartup(): void {
    runValidatePersistedMetadataOnStartup(
      this.db!,
      this.requireStatements(),
      this.maxManifestBytes,
      () => this.getPersistedMetadataBytes(),
    );
  }

  static verifyLegacyWorkspaceDryRun(projectRoot: string, maxManifestBytes = MAX_WORKSPACE_MANIFEST_BYTES): void {
    runVerifyLegacyWorkspaceDryRun(projectRoot, maxManifestBytes);
  }

  private async migrateLegacyWorkspace(legacyManifestPath: string, dbPath: string): Promise<void> {
    await runMigrateLegacyWorkspace({
      dataRoot: this.dataRoot,
      legacyManifestPath,
      dbPath,
      maxManifestBytes: this.maxManifestBytes,
      ensureArtifactStoreLoaded: () => this.ensureArtifactStoreLoaded(),
    });
  }

  private async seedDemoWorkspace(): Promise<void> {
    await runSeedDemoWorkspace({
      runWriteTransaction: (fn) => this.runWriteTransaction(fn),
      requireStatements: () => this.requireStatements(),
      ingestBufferInternal: (projectId, originalName, buffer, isSampleData) =>
        this.ingestBufferInternal(projectId, originalName, buffer, isSampleData),
    });
  }

  private prepareStatements(db: DatabaseSync): PreparedStatements {
    return prepareStatements(db);
  }

  private requireStatements(): PreparedStatements {
    if (!this.db || !this.stmts) {
      throw new Error('Project repository is not initialized');
    }
    return this.stmts;
  }

  private ensureDatabaseOpenForWrite(): void {
    if (this.db && this.stmts) return;
    mkdirSync(this.dataRoot, { recursive: true, mode: 0o700 });
    const rootStat = lstatSync(this.dataRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error('Unsafe project persistence root');
    }
    if ((rootStat.mode & 0o077) !== 0) chmodSync(this.dataRoot, 0o700);
    const dbPath = this.getDatabasePath();
    const legacyManifestPath = path.join(this.dataRoot, LEGACY_MANIFEST_FILENAME);
    let dbExists = false;
    try {
      validatePrivateDatabaseFile(dbPath);
      dbExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (dbExists) {
      this.openExistingDatabase(dbPath);
    } else if (existsSync(legacyManifestPath)) {
      throw new Error('Legacy workspace requires async ensureInitialized() before writing');
    } else {
      this.createFreshDatabase(dbPath);
      this.reconcileSourceStorageDirectory();
    }
    this.initialized = true;
  }

  private runWriteTransaction<T>(fn: () => T, onPostCommitUncertain?: () => void): T {
    this.assertWritable();
    if (!this.db) {
      this.ensureDatabaseOpenForWrite();
    }
    if (!this.db) throw new Error('Project repository is not initialized');
    if (this.persistenceUncertain) {
      throw new Error('PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED');
    }
    const db = this.db;
    db.exec('BEGIN IMMEDIATE;');
    let committed = false;
    try {
      this.fault?.('manifest-write');
      const result = fn();
      const metadataBytes = this.getPersistedMetadataBytes();
      if (metadataBytes > this.maxManifestBytes) {
        throw new Error(
          `CALISMA_ALANI_MANIFEST_LIMITI_ASILDI: Çalışma alanı manifest boyutu (${metadataBytes} bayt) desteklenen sınırı (${this.maxManifestBytes} bayt) aşıyor.`,
        );
      }
      this.fault?.('manifest-rename');
      db.exec('COMMIT;');
      committed = true;
      try {
        this.fault?.('manifest-directory-fsync');
      } catch (error) {
        this.persistenceUncertain = true;
        onPostCommitUncertain?.();
        throw error;
      }
      const dbPath = this.getDatabasePath();
      ensurePrivateMode(dbPath);
      ensurePrivateMode(`${dbPath}-wal`);
      ensurePrivateMode(`${dbPath}-shm`);
      // Advance SQLite WAL-index read mark as part of the write so subsequent
      // read-only projections never mutate the -shm file on disk.
      this.stmts?.listProjects.get();
      return result;
    } catch (error) {
      if (!committed) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          this.persistenceUncertain = true;
        }
      }
      this.derivedArchetypeCache.clear();
      throw error;
    }
  }

  private requireExistingPrivateDirectory(directory: string, label: string): void {
    let metadata;
    try {
      metadata = lstatSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new WorkspaceNotInitializedError(`WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (${label} is missing); start the application once before launching MCP.`);
      }
      throw error;
    }
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error(`Unsafe ${label}`);
    }
    if ((metadata.mode & 0o077) !== 0) {
      throw new Error(`Unsafe ${label} permissions (read-only initialization will not repair permissions)`);
    }
  }

  private resetUninitializedState(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close error during reset.
      }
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
    if (!this.initialized) {
      return this.getSourceStorageAccounting();
    }
    this.reconcileSourceStorageDirectory();
    return this.getSourceStorageAccounting();
  }

  private getSourceStorageDirectories(): string[] {
    const dirs = new Set<string>();
    if (this.primaryArtifactStore) {
      dirs.add(path.join(this.primaryArtifactStore.getRoot(), 'objects', 'source'));
    }
    if (this.fallbackArtifactStore) {
      dirs.add(path.join(this.fallbackArtifactStore.getRoot(), 'objects', 'source'));
    }
    if (dirs.size === 0) {
      dirs.add(path.join(this.dataRoot, 'artifacts-v1', 'objects', 'source'));
    }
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
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prior = this.admissionQueue;
    this.admissionQueue = prior.then(() => next);
    await prior;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  listProjects(): ProjectRecord[] {
    if (!this.db || !this.stmts) return [];
    const rows = this.stmts.listProjects.all() as DbRow[];
    const projects = rows.map((row) => JSON.parse(String(row.record_json)) as ProjectRecord);
    if (this.uncertainHiddenProjectIds.size > 0) {
      return projects.filter((p) => !this.uncertainHiddenProjectIds.has(p.projectId));
    }
    return projects;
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
    if (cached && cached.sha256 === report.sha256) {
      return cached.archetypes;
    }
    const archetypes = deriveArchetypesFromIdml(report);
    this.derivedArchetypeCache.set(report.fileId, { sha256: report.sha256, archetypes });
    return archetypes;
  }

  private getDesignDnaState(projectId: string): PersistedProjectDesignDnaState | undefined {
    if (!this.stmts || this.uncertainHiddenProjectIds.has(projectId)) return undefined;
    const row = this.stmts.getDesignDnaState.get(projectId) as DbRow | undefined;
    if (!row || row.state_json === null || row.state_json === undefined) return undefined;
    return JSON.parse(String(row.state_json)) as PersistedProjectDesignDnaState;
  }

  private runAutoDesignDnaExtraction(
    projectId: string,
    isSampleData: boolean,
    report: IdmlInspectionReport,
  ): AutoDesignDnaExtractionStatus {
    const ownerProject = this.getProject(projectId);
    if (
      !isSampleData &&
      ownerProject &&
      !ownerProject.isSampleData &&
      report.spreads.some((spread) => spread.spreadType === 'document-spread')
    ) {
      try {
        const extracted = this.extractDesignDna(projectId);
        return {
          status: 'completed',
          stateVersion: extracted.designDna.stateVersion,
        };
      } catch (extractionError) {
        return {
          status: 'failed',
          retryable: !this.persistenceUncertain,
          error: (extractionError as Error).message,
        };
      }
    }
    return { status: 'skipped' };
  }

  getProjectArchetypes(projectId: string): LayoutArchetype[] {
    if (!this.stmts || this.uncertainHiddenProjectIds.has(projectId)) return [];
    const profileRow = this.stmts.getDesignProfile.get(projectId) as DbRow | undefined;
    if (!profileRow) return [];
    const designProfile = JSON.parse(String(profileRow.profile_json)) as DesignProfile;
    if (this.getDesignDnaState(projectId)) {
      return designProfile.archetypes;
    }
    const derived: LayoutArchetype[] = [];
    for (const row of this.stmts.listIdmlReportsByProject.all(projectId) as DbRow[]) {
      const report = JSON.parse(String(row.report_json)) as IdmlInspectionReport;
      derived.push(...this.getDerivedArchetypesForReport(report));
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
    const files = (this.stmts.listFilesByProject.all(projectId) as DbRow[]).map(
      (row) => JSON.parse(String(row.record_json)) as UploadedFileRecord,
    );
    const issuePlans = (this.stmts.listIssuePlansByProject.all(projectId) as DbRow[]).map(
      (row) => JSON.parse(String(row.plan_json)) as VersionedIssuePlan,
    );
    const idmlReports = Number((this.stmts.countIdmlReportsByProject.get(projectId) as DbRow | undefined)?.count ?? 0);
    const articles = Number((this.stmts.countArticlesByProject.get(projectId) as DbRow | undefined)?.count ?? 0);
    const compositions = this.uncertainCompositionOverrides.size > 0
      ? this.listIssueCompositions(projectId).length
      : Number((this.stmts.countIssueCompositionsByProject.get(projectId) as DbRow | undefined)?.count ?? 0);
    return {
      project,
      files,
      issuePlans,
      counts: { idmlReports, articles, compositions },
    };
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

  createProject(input: {
    name: string;
    publicationTitle: string;
    issnOrCode?: string;
  }): ProjectRecord {
    this.assertWritable();
    const projectId = `proj-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const record: ProjectRecord = {
      projectId,
      name: input.name.trim(),
      publicationTitle: input.publicationTitle.trim(),
      issnOrCode: input.issnOrCode?.trim() || undefined,
      createdAt: now,
      isSampleData: false,
    };

    const emptyCleanProfile: DesignProfile = {
      schemaVersion: SCHEMA_VERSION,
      profileId: `profile-${projectId}`,
      version: '0.0.0-empty',
      publicationName: record.publicationTitle,
      issueLineageCount: 0,
      pageDimensionsMm: null,
      globalTokens: {
        fontFamilies: [],
        primaryBodySizePt: null,
        primaryLeadingPt: null,
        swatches: [],
        columnGrid: 'Henüz ölçülmedi — gerçek .idml arşivi içe aktarıldığında ve Faz B Tasarım DNA analizi çalıştırıldığında oluşturulur.',
      },
      rules: [],
      archetypes: [],
      isSampleData: false,
    };

    const initialPlan: VersionedIssuePlan = {
      schemaVersion: SCHEMA_VERSION,
      planId: `plan-${projectId}-01`,
      projectId,
      publicationId: `pub-${projectId}`,
      issueTitle: `${record.publicationTitle} — Yeni Sayı Taslağı`,
      issueNumber: '1',
      version: 1,
      updatedAt: now,
      status: 'proposed',
      targetPageBudget: 48,
      articles: [],
      createdBy: 'user-authored',
      nativeLayoutVerified: false,
      isSampleData: false,
    };

    this.runWriteTransaction(
      () => {
        const stmts = this.requireStatements();
        stmts.insertProject.run(record.projectId, record.createdAt, JSON.stringify(record));
        stmts.upsertDesignProfile.run(record.projectId, JSON.stringify(emptyCleanProfile));
        stmts.upsertIssuePlan.run(initialPlan.planId, initialPlan.projectId, initialPlan.version, JSON.stringify(initialPlan));
      },
      () => {
        this.uncertainHiddenProjectIds.add(record.projectId);
      },
    );

    return record;
  }

  getWorkspaceSnapshot(projectId: string): ProjectWorkspaceSnapshot | null {
    if (!this.stmts) return null;
    const projectRow = this.stmts.getProject.get(projectId) as DbRow | undefined;
    if (!projectRow) return null;
    const project = JSON.parse(String(projectRow.record_json)) as ProjectRecord;

    const files = (this.stmts.listFilesByProject.all(projectId) as DbRow[]).map(
      (row) => JSON.parse(String(row.record_json)) as UploadedFileRecord,
    );
    const idmlReports: Record<string, IdmlInspectionReport> = {};
    for (const row of this.stmts.listIdmlReportsByProject.all(projectId) as DbRow[]) {
      idmlReports[String(row.file_id)] = JSON.parse(String(row.report_json)) as IdmlInspectionReport;
    }
    const articles = (this.stmts.listArticlesByProject.all(projectId) as DbRow[]).map(
      (row) => JSON.parse(String(row.article_json)) as StructuredArticle,
    );
    const issuePlans = (this.stmts.listIssuePlansByProject.all(projectId) as DbRow[]).map(
      (row) => JSON.parse(String(row.plan_json)) as VersionedIssuePlan,
    );
    const issueCompositions = this.listIssueCompositions(projectId);
    const profileRow = this.stmts.getDesignProfile.get(projectId) as DbRow | undefined;
    if (!profileRow) {
      throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
    }
    const designProfile = JSON.parse(String(profileRow.profile_json)) as DesignProfile;

    const persistedDesignDna = this.getDesignDnaState(projectId);
    const workspaceDesignProfile: DesignProfile = persistedDesignDna
      ? designProfile
      : {
          ...designProfile,
          archetypes: [
            ...designProfile.archetypes,
            ...Object.values(idmlReports).flatMap((report) =>
              this.getDerivedArchetypesForReport(report)
            ),
          ],
        };

    return {
      project,
      files,
      idmlReports,
      articles,
      issuePlans,
      issueCompositions,
      designProfile: workspaceDesignProfile,
      archetypes: workspaceDesignProfile.archetypes,
      ...(persistedDesignDna
        ? { designDna: buildProjectDesignDnaSummary(persistedDesignDna) }
        : {}),
    };
  }

  async ingestPublishedSource(
    projectId: string,
    originalName: string,
    artifact: NativeArtifactMetadata,
    isSampleData: boolean,
    source?: { bytes?: Buffer; sourceFilePath?: string },
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
    const ingest = async () => {
      this.assertWritable();
      if (!this.initialized && !this.initializing) await this.ensureInitialized();
      return this.ingestPublishedSourceInternal(projectId, originalName, artifact, isSampleData, source);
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
      publishAndPersistAcceptedSource: (projectId, record, input, extras, targetArtifactStore) =>
        this.publishAndPersistAcceptedSource(projectId, record, input, extras, targetArtifactStore),
      runAutoDesignDnaExtraction: (projectId, isSampleData, report) =>
        this.runAutoDesignDnaExtraction(projectId, isSampleData, report),
      sanitizeFilename,
    };
  }

  private async ingestPublishedSourceInternal(
    projectId: string,
    originalName: string,
    artifact: NativeArtifactMetadata,
    isSampleData: boolean,
    source?: { bytes?: Buffer; sourceFilePath?: string },
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
    return ingestPublishedSourceImpl(this.getIngestionHost(), projectId, originalName, artifact, isSampleData, source);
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

  private async publishAndPersistAcceptedSource(
    projectId: string,
    record: UploadedFileRecord,
    input: { bytes: Buffer } | { sourceFilePath: string },
    extras?: { idmlReport?: IdmlInspectionReport; article?: StructuredArticle },
    targetArtifactStore?: LocalArtifactStore,
  ): Promise<NativeArtifactMetadata> {
    return this.serializeAdmission(async () => {
      this.assertWorkspaceQuota(record.sizeBytes);
      const artifactStore = targetArtifactStore ?? (await this.ensureArtifactStoreLoaded());
      if (!artifactStore.isLoaded) {
        await artifactStore.load();
      }
      const artifact =
        'bytes' in input
          ? await artifactStore.putSource({ projectId, bytes: input.bytes })
          : await artifactStore.putSource({ projectId, sourceFilePath: input.sourceFilePath });
      if (artifact.sha256 !== record.sha256 || artifact.sizeBytes !== record.sizeBytes) {
        await artifactStore.discardUnreferencedSource(artifact.artifactId);
        throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
      }
      try {
        this.runWriteTransaction(() => {
          const s = this.requireStatements();
          s.insertFile.run(
            record.fileId,
            record.projectId,
            artifact.artifactId,
            record.sha256,
            record.sizeBytes,
            record.kind,
            JSON.stringify(record),
          );
          if (extras?.idmlReport) {
            s.insertIdmlReport.run(record.fileId, extras.idmlReport.sha256, JSON.stringify(extras.idmlReport));
          }
          if (extras?.article) {
            s.insertArticle.run(
              extras.article.articleId,
              extras.article.sourceFileId,
              extras.article.sourceSha256,
              JSON.stringify(extras.article),
            );
          }
        });
      } catch (error) {
        if (this.persistenceUncertain) {
          this.unreferencedBlobBytes += record.sizeBytes;
          this.unreferencedBlobCount += 1;
        } else {
          const cleanup = await artifactStore.discardUnreferencedSource(
            artifact.artifactId,
            () => this.fault?.('blob-cleanup'),
          );
          if (!cleanup.unlinked) {
            this.unreferencedBlobBytes += cleanup.retainedBytes;
            this.unreferencedBlobCount += 1;
          }
        }
        throw error;
      }
      this.activeBlobBytes += record.sizeBytes;
      this.activeFileCount += 1;
      return artifact;
    });
  }

  async ingestFilePath(
    projectId: string,
    originalName: string,
    sourceFilePath: string,
    isSampleData: boolean,
    targetArtifactStore?: LocalArtifactStore,
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    artifact?: NativeArtifactMetadata;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
    this.assertWritable();
    if (!this.initialized) await this.ensureInitialized();
    return ingestFilePathImpl(
      this.getIngestionHost(),
      projectId,
      originalName,
      sourceFilePath,
      isSampleData,
      targetArtifactStore,
    );
  }

  async ingestBuffer(
    projectId: string,
    originalName: string,
    buffer: Buffer,
    isSampleData: boolean,
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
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
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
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
    return row && row.artifact_id !== null && row.artifact_id !== undefined ? String(row.artifact_id) : undefined;
  }

  getFileBuffer(fileId: string): Buffer | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.getFile.get(fileId) as DbRow | undefined;
    if (!row || row.artifact_id === null || row.artifact_id === undefined) return undefined;
    const artifactId = String(row.artifact_id);
    const expectedSha256 = String(row.sha256);
    const expectedSize = Number(row.size_bytes);
    const store = this.resolveArtifactStoreForId(artifactId);
    if (!store || !store.isLoaded) return undefined;
    const bytes = store.readSync(artifactId, expectedSha256);
    if (bytes.length !== expectedSize) {
      throw new Error(`Persisted source integrity check failed: ${fileId}`);
    }
    return bytes;
  }

  async readFileBuffer(fileId: string): Promise<Buffer | undefined> {
    if (!this.stmts) return undefined;
    const row = this.stmts.getFile.get(fileId) as DbRow | undefined;
    if (!row || row.artifact_id === null || row.artifact_id === undefined) return undefined;
    const artifactId = String(row.artifact_id);
    const expectedSha256 = String(row.sha256);
    const expectedSize = Number(row.size_bytes);
    const store = this.resolveArtifactStoreForId(artifactId);
    if (!store) return undefined;
    if (!store.isLoaded) await store.load();
    const metadata = await store.get(artifactId);
    if (!metadata || metadata.sha256 !== expectedSha256 || metadata.sizeBytes !== expectedSize) {
      throw new Error(`Persisted source integrity check failed: ${fileId}`);
    }
    const bytes = await store.read(artifactId);
    if (bytes.length !== expectedSize) {
      throw new Error(`Persisted source integrity check failed: ${fileId}`);
    }
    return bytes;
  }

  async verifyAllSourceIntegrity(): Promise<void> {
    const stmts = this.requireStatements();
    const rows = stmts.listAllFiles.all() as DbRow[];
    for (const row of rows) {
      if (row.artifact_id === null || row.artifact_id === undefined) {
        continue;
      }
      const fileId = String(row.file_id);
      const artifactId = String(row.artifact_id);
      const expectedSha256 = String(row.sha256);
      const expectedSize = Number(row.size_bytes);
      const store = this.resolveArtifactStoreForId(artifactId);
      if (!store) {
        throw new Error(`Persisted source artifact store missing: ${fileId}`);
      }
      if (!store.isLoaded) await store.load();
      const metadata = await store.get(artifactId);
      if (!metadata || metadata.sha256 !== expectedSha256 || metadata.sizeBytes !== expectedSize) {
        throw new Error(`Persisted source integrity check failed: ${fileId}`);
      }
      const bytes = await store.read(artifactId);
      if (bytes.length !== expectedSize || crypto.createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
        throw new Error(`Persisted source integrity check failed: ${fileId}`);
      }
    }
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
    if (this.uncertainCompositionOverrides.has(record.compositionId)) {
      return this.uncertainCompositionOverrides.get(record.compositionId);
    }
    return record;
  }

  findCompositionByJobId(jobId: string): IssueCompositionRecord | undefined {
    if (!this.stmts) return undefined;
    const row = this.stmts.findCompositionByJobId.get(jobId) as DbRow | undefined;
    if (!row) return undefined;
    const record = JSON.parse(String(row.record_json)) as IssueCompositionRecord;
    if (this.uncertainCompositionOverrides.has(record.compositionId)) {
      return this.uncertainCompositionOverrides.get(record.compositionId);
    }
    return record;
  }

  saveIssueComposition(record: IssueCompositionRecord): void {
    this.assertWritable();
    const parsed = IssueCompositionRecordSchema.parse(record);
    const projectRow = this.requireStatements().getProject.get(parsed.projectId) as DbRow | undefined;
    const project = projectRow ? (JSON.parse(String(projectRow.record_json)) as ProjectRecord) : undefined;
    if (!project || project.isSampleData) throw new Error('COMPOSITION_PROJECT_NOT_WRITABLE');
    const v2 = IssueCompositionRecordV2Schema.safeParse(parsed);
    if (v2.success) {
      const value = v2.data;
      const sourceLayout = this.getFile(value.idmlSourceFileId);
      const plan = this.getIssuePlan(value.planId);
      if (
        sourceLayout?.projectId !== value.projectId ||
        sourceLayout.kind !== 'idml' ||
        sourceLayout.sha256 !== value.idmlSourceSha256 ||
        plan?.projectId !== value.projectId ||
        plan.version !== value.planVersion
      ) {
        throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
      }
      for (const item of value.articles) {
        const sourceArticle = this.getArticle(item.articleId);
        const sourceDocx = this.getFile(item.docxFileId);
        if (
          !sourceArticle ||
          sourceArticle.sourceSha256 !== item.docxSha256 ||
          sourceArticle.sourceFileId !== item.docxFileId ||
          sourceDocx?.projectId !== value.projectId ||
          sourceDocx.kind !== 'docx' ||
          sourceDocx.sha256 !== item.docxSha256
        ) {
          throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
        }
      }
    } else {
      const legacy = LegacyIssueCompositionRecordSchema.parse(parsed);
      const sourceLayout = this.getFile(legacy.sourceIdmlFileId);
      const sourceArticle = this.getArticle(legacy.articleId);
      const sourceDocx = this.getFile(legacy.sourceDocxFileId);
      if (
        sourceLayout?.projectId !== legacy.projectId ||
        sourceLayout.sha256 !== legacy.sourceIdmlSha256 ||
        sourceArticle?.sourceSha256 !== legacy.sourceDocxSha256 ||
        sourceArticle.sourceFileId !== legacy.sourceDocxFileId ||
        sourceDocx?.projectId !== legacy.projectId ||
        sourceDocx.sha256 !== legacy.sourceDocxSha256
      ) {
        throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
      }
    }

    const existing = this.getIssueComposition(parsed.compositionId);
    const byJob = this.findCompositionByJobId(parsed.jobId);
    const byDigest = this.findCompositionByRequestDigest(parsed.projectId, parsed.requestDigest);
    if (
      (existing && (existing.requestDigest !== parsed.requestDigest || existing.jobId !== parsed.jobId)) ||
      (byJob && byJob.compositionId !== parsed.compositionId) ||
      (byDigest && (byDigest.jobId !== parsed.jobId || byDigest.compositionId !== parsed.compositionId))
    ) {
      throw new Error('COMPOSITION_IDEMPOTENCY_RECORD_CONFLICT');
    }

    const existingV2 = existing ? IssueCompositionRecordV2Schema.safeParse(existing) : undefined;
    if (existing && existingV2?.success && v2.success) {
      if (
        !sameCompositionIdentity(existingV2.data, v2.data) ||
        !canAdvanceComposition(existingV2.data.lifecycleStatus, v2.data.lifecycleStatus)
      ) {
        throw new Error('COMPOSITION_LIFECYCLE_TRANSITION_INVALID');
      }
      if (
        (existingV2.data.producerBinding && JSON.stringify(existingV2.data.producerBinding) !== JSON.stringify(v2.data.producerBinding)) ||
        (existingV2.data.refusalCode && existingV2.data.refusalCode !== v2.data.refusalCode)
      ) {
        throw new Error('COMPOSITION_PRODUCER_OR_REFUSAL_BINDING_IMMUTABLE');
      }
      if (
        (existingV2.data.derivativeArtifactId && existingV2.data.derivativeArtifactId !== v2.data.derivativeArtifactId) ||
        (existingV2.data.qcArtifactId && existingV2.data.qcArtifactId !== v2.data.qcArtifactId) ||
        (existingV2.data.derivativeSha256 && existingV2.data.derivativeSha256 !== v2.data.derivativeSha256)
      ) {
        throw new Error('COMPOSITION_ARTIFACT_IDENTITY_CHANGED');
      }
    } else if (existing && !v2.success) {
      if (JSON.stringify(existing) !== JSON.stringify(parsed)) {
        throw new Error('LEGACY_COMPOSITION_RECORD_IMMUTABLE');
      }
      return;
    }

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
      () => {
        this.uncertainCompositionOverrides.set(parsed.compositionId, existing);
      },
    );
  }

  listIssuePlanTransitions(planId: string): IssuePlanTransitionAuditRecord[] {
    if (!this.stmts) return [];
    const rows = this.stmts.listIssuePlanTransitionsByPlan.all(planId) as DbRow[];
    return rows.map((row) => JSON.parse(String(row.record_json)) as IssuePlanTransitionAuditRecord);
  }

  saveIssuePlan(plan: VersionedIssuePlan, transitionRecord?: IssuePlanTransitionAuditRecord): void {
    this.assertWritable();
    // Validate the persisted contract before mutating repository state. In particular,
    // section identity and membership must survive both the in-memory and database paths.
    const parsed = VersionedIssuePlanSchema.parse(plan);
    const existing = this.getIssuePlan(parsed.planId);
    if (existing && existing.projectId !== parsed.projectId) {
      throw new Error('SAYI_PLANI_PROJE_KIMLIGI_DEGISIMI_REDDEDILDI');
    }
    if (existing && parsed.version !== existing.version + 1) {
      throw new Error('SAYI_PLANI_SURUM_ARTISI_GECERSIZ');
    }
    if (!existing && parsed.version !== 1) {
      throw new Error('SAYI_PLANI_ILK_SURUMU_GECERSIZ');
    }
    const sectionIds = new Set((parsed.sectionConstraints ?? []).map((section) => section.sectionId));
    for (const item of parsed.articles) {
      if (item.sectionId !== undefined && !sectionIds.has(item.sectionId)) {
        throw new Error(`SAYI_PLANI_BOLUM_KIMLIGI_BULUNAMADI:${item.sectionId}`);
      }
    }
    const parsedTransition = transitionRecord
      ? IssuePlanTransitionAuditRecordSchema.parse(transitionRecord)
      : undefined;
    if (
      parsedTransition &&
      (parsedTransition.planId !== parsed.planId ||
        parsedTransition.projectId !== parsed.projectId ||
        parsedTransition.nextVersion !== parsed.version)
    ) {
      throw new Error('SAYI_PLANI_GECIS_KAYDI_KIMLIK_UYUSMAZLIGI');
    }

    this.runWriteTransaction(() => {
      const stmts = this.requireStatements();
      stmts.upsertIssuePlan.run(
        parsed.planId,
        parsed.projectId,
        parsed.version,
        JSON.stringify(parsed),
      );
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
    if (!snap) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
    }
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
    const projects = new Map<string, ProjectRecord>();
    const files = new Map<string, UploadedFileRecord>();
    const idmlReports = new Map<string, IdmlInspectionReport>();
    const articles = new Map<string, StructuredArticle>();
    const designProfiles = new Map<string, DesignProfile>();
    const designDnaStates = new Map<string, PersistedProjectDesignDnaState>();
    if (!this.initialized || !this.db || !this.stmts) {
      return {
        projects,
        files,
        fileBuffers: { get: () => undefined },
        idmlReports,
        articles,
        designProfiles,
        designDnaStates,
      };
    }
    const project = this.getProject(projectId);
    if (project) projects.set(projectId, project);
    const profile = this.getDesignProfileRecord(projectId);
    if (profile) designProfiles.set(projectId, profile);
    const state = this.getDesignDnaState(projectId);
    if (state) designDnaStates.set(projectId, state);
    if (includeProjectAssets && project) {
      const stmts = this.requireStatements();
      for (const row of stmts.listFilesByProject.all(projectId) as DbRow[]) {
        const file = JSON.parse(String(row.record_json)) as UploadedFileRecord;
        files.set(file.fileId, file);
      }
      for (const row of stmts.listIdmlReportsByProject.all(projectId) as DbRow[]) {
        const report = JSON.parse(String(row.report_json)) as IdmlInspectionReport;
        idmlReports.set(String(row.file_id), report);
      }
      for (const row of stmts.listArticlesByProject.all(projectId) as DbRow[]) {
        const article = JSON.parse(String(row.article_json)) as StructuredArticle;
        articles.set(article.articleId, article);
      }
    }
    return {
      projects,
      files,
      fileBuffers: { get: (fileId: string) => this.getFileBuffer(fileId) },
      idmlReports,
      articles,
      designProfiles,
      designDnaStates,
    };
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
    return {
      designProfile,
      designDna: buildProjectDesignDnaSummary(state),
    };
  }

  reviewDesignDnaRule(
    projectId: string,
    ruleId: string,
    input: DesignDnaReviewInput,
  ) {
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
    return {
      rule: updatedRule,
      ...buildDesignDnaReviewResponse(nextState, nextProfile, input.expectedEraId),
    };
  }

  reviewDesignDnaArchetype(
    projectId: string,
    archetypeId: string,
    input: DesignDnaReviewInput,
  ) {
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
    return {
      archetype: updatedArchetype,
      ...buildDesignDnaReviewResponse(nextState, nextProfile, input.expectedEraId),
    };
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
      const s = this.requireStatements();
      s.upsertDesignDnaState.run(projectId, JSON.stringify(nextState));
    });
    return {
      trace,
      chainVerification,
      designDna: buildProjectDesignDnaSummary(nextState, input.targetDesignEraId),
    };
  }
}

const defaultProjectRoot = process.env.FOLIOWEAVE_DATA_DIR
  ? path.join(path.resolve(process.env.FOLIOWEAVE_DATA_DIR), 'projects-v1')
  : process.env.NODE_TEST_CONTEXT
    ? path.join(os.tmpdir(), `folioweave-test-workspace-${process.pid}-${crypto.randomUUID()}`)
    : path.join(os.homedir(), '.local', 'share', 'folioweave', 'projects-v1');

export const projectRepository = new ProjectRepository(defaultProjectRoot);
