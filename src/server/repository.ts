import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  constants as fsConstants,
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import {
  DesignProfile,
  DesignProfileSchema,
  IdmlInspectionReport,
  IdmlInspectionReportSchema,
  IssueCompositionRecord,
  IssueCompositionRecordSchema,
  IssueCompositionRecordV2Schema,
  IssuePlanTransitionAuditRecord,
  IssuePlanTransitionAuditRecordSchema,
  LegacyIssueCompositionRecordSchema,
  LayoutArchetype,
  NativeArtifactMetadata,
  ProjectRecord,
  ProjectRecordSchema,
  SCHEMA_VERSION,
  StructuredArticle,
  StructuredArticleSchema,
  UploadedFileRecord,
  UploadedFileRecordSchema,
  VersionedIssuePlan,
  VersionedIssuePlanSchema,
} from '../../packages/contracts/src/index.ts';
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../../packages/docx-core/src/index.ts';
import { deriveArchetypesFromIdml, estimateHeuristicPageRange } from '../../packages/issue-planner/src/index.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  getSampleArchetypes,
  getSampleDesignProfile,
} from '../../packages/fixtures/src/index.ts';
import { LocalArtifactStore } from './artifact-store.ts';
import {
  ArchetypeLibraryStore,
  EditorialOverrideTrace,
  type DesignDnaConstraintBundle,
} from '../../packages/design-dna/src/index.ts';
import {
  AutoDesignDnaExtractionStatus,
  PersistedProjectDesignDnaState,
  PersistedProjectDesignDnaStateSchema,
  ProjectDesignDnaSummary,
  appendProjectEditorialOverride,
  assertDesignDnaStateVersion,
  buildProjectDesignDnaConstraintBundle,
  buildProjectDesignDnaSummary,
  extractProjectDesignDna,
  syncDesignProfileFromLibrary,
  validatePersistedProjectDesignDnaState,
} from './design-dna-state.ts';
import { assertProjectRepositoryStoreRoot, assertProjectRepositoryWritable, isProjectRepositoryBound, withProjectWriterOperation } from './writer-authority.ts';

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

interface LegacyPersistedWorkspace {
  schemaVersion: 1;
  projects: ProjectRecord[];
  files: UploadedFileRecord[];
  idmlReports: Array<[string, IdmlInspectionReport]>;
  articles: Array<[string, StructuredArticle]>;
  issuePlans: Array<[string, VersionedIssuePlan]>;
  designProfiles: Array<[string, DesignProfile]>;
  issueCompositions: Array<[string, IssueCompositionRecord]>;
  issuePlanTransitions?: IssuePlanTransitionAuditRecord[];
  designDnaStates?: Array<[string, PersistedProjectDesignDnaState]>;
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

export const WORKSPACE_DB_FILENAME = 'workspace-v1.sqlite';
const LEGACY_MANIFEST_FILENAME = 'workspace-v1.json';
const LEGACY_SOURCES_DIR = 'source-bytes';
const SOURCE_FILE_ID = /^file-[a-f0-9]{8}$/;
const SAFE_ARTIFACT_ID = /^art_[a-f0-9-]{36}$/;
const SHA256_HEX = /^[a-f0-9]{64}$/;
const MAX_WORKSPACE_MANIFEST_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_WORKSPACE_STORED_FILES = 256;
const DEFAULT_MAX_WORKSPACE_STORED_BYTES = 256 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const WORKSPACE_SCHEMA_VERSION = '1';

const WORKSPACE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  record_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  file_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  artifact_id TEXT,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  kind TEXT NOT NULL,
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_project_id ON files(project_id);
CREATE TABLE IF NOT EXISTS idml_reports (
  file_id TEXT PRIMARY KEY REFERENCES files(file_id),
  sha256 TEXT NOT NULL,
  report_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS articles (
  article_id TEXT PRIMARY KEY,
  source_file_id TEXT NOT NULL REFERENCES files(file_id),
  source_sha256 TEXT NOT NULL,
  article_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_articles_source_file_id ON articles(source_file_id);
CREATE TABLE IF NOT EXISTS issue_plans (
  plan_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  version INTEGER NOT NULL,
  plan_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_issue_plans_project_id ON issue_plans(project_id);
CREATE TABLE IF NOT EXISTS design_profiles (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
  profile_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_compositions (
  composition_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  job_id TEXT NOT NULL UNIQUE,
  request_digest TEXT NOT NULL,
  record_json TEXT NOT NULL,
  UNIQUE(project_id, request_digest)
);
CREATE INDEX IF NOT EXISTS idx_issue_compositions_project_id ON issue_compositions(project_id);
CREATE TABLE IF NOT EXISTS design_dna_states (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
  state_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS issue_plan_transitions (
  transition_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES issue_plans(plan_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  record_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_issue_plan_transitions_plan_id ON issue_plan_transitions(plan_id);
`;

interface PreparedStatements {
  listProjects: StatementSync;
  getProject: StatementSync;
  insertProject: StatementSync;
  listFilesByProject: StatementSync;
  getFile: StatementSync;
  countFilesByProject: StatementSync;
  insertFile: StatementSync;
  getIdmlReport: StatementSync;
  listIdmlReportsByProject: StatementSync;
  countIdmlReportsByProject: StatementSync;
  insertIdmlReport: StatementSync;
  getArticle: StatementSync;
  getArticleByFileId: StatementSync;
  listArticlesByProject: StatementSync;
  countArticlesByProject: StatementSync;
  insertArticle: StatementSync;
  getIssuePlan: StatementSync;
  listIssuePlansByProject: StatementSync;
  countIssuePlansByProject: StatementSync;
  upsertIssuePlan: StatementSync;
  listIssuePlanTransitionsByPlan: StatementSync;
  insertIssuePlanTransition: StatementSync;
  getDesignProfile: StatementSync;
  upsertDesignProfile: StatementSync;
  getDesignDnaState: StatementSync;
  upsertDesignDnaState: StatementSync;
  getIssueComposition: StatementSync;
  listIssueCompositionsByProject: StatementSync;
  countIssueCompositionsByProject: StatementSync;
  findCompositionByRequestDigest: StatementSync;
  findCompositionByJobId: StatementSync;
  upsertIssueComposition: StatementSync;
  listAllFiles: StatementSync;
  getPersistedMetadataBytes: StatementSync;
}

type DbRow = Record<string, string | number | null>;

function ensurePrivateMode(filePath: string): void {
  try {
    const stat = lstatSync(filePath);
    if (stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) !== 0) {
      chmodSync(filePath, 0o600);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function validatePrivateDatabaseFile(dbPath: string): void {
  const stat = lstatSync(dbPath);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())
  ) {
    throw new Error('Unsafe persisted project database');
  }
}

function fsyncDirectorySync(dirPath: string): void {
  const dirFd = openSync(dirPath, fsConstants.O_RDONLY);
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function sniffFilePrefixFromFile(filePath: string, expected: Buffer): boolean {
  const stat = lstatSync(filePath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw new Error('Unsafe source upload file');
  }
  const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.alloc(expected.length);
    const bytesRead = readSync(fd, header, 0, expected.length, 0);
    return bytesRead === expected.length && header.equals(expected);
  } finally {
    closeSync(fd);
  }
}

function sniffPdfHeaderFromFile(filePath: string): boolean {
  return sniffFilePrefixFromFile(filePath, Buffer.from('%PDF-', 'ascii'));
}

function sniffPngHeaderFromFile(filePath: string): boolean {
  return sniffFilePrefixFromFile(filePath, PNG_MAGIC);
}

function sniffJpegHeaderFromFile(filePath: string): boolean {
  return sniffFilePrefixFromFile(filePath, JPEG_MAGIC);
}

function hashPrivateSourceFileSync(filePath: string): { sha256: string; sizeBytes: number } {
  const before = lstatSync(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error('Unsafe source upload file');
  }
  const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd);
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error('Source upload file changed during read');
    }
    const hasher = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let sizeBytes = 0;
    while (true) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      hasher.update(chunk.subarray(0, bytesRead));
      sizeBytes += bytesRead;
    }
    return { sha256: hasher.digest('hex'), sizeBytes };
  } finally {
    closeSync(fd);
  }
}

function readPrivateSourceFileSync(filePath: string): Buffer {
  const before = lstatSync(filePath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || (before.mode & 0o077) !== 0) {
    throw new Error('Unsafe source upload file');
  }
  const fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd);
    if (!after.isFile() || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error('Source upload file changed during read');
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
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
    const stmts = this.requireStatements();
    const projectRows = stmts.listProjects.all() as DbRow[];
    const projectIds = new Set<string>();
    const projectsById = new Map<string, ProjectRecord>();
    for (const row of projectRows) {
      const project = ProjectRecordSchema.parse(JSON.parse(String(row.record_json)));
      if (project.projectId !== String(row.project_id)) {
        throw new Error('Persisted project identity mismatch');
      }
      projectIds.add(project.projectId);
      projectsById.set(project.projectId, project);
    }

    if (this.getPersistedMetadataBytes() > this.maxManifestBytes) {
      throw new Error('Persisted project manifest exceeds the supported size limit');
    }

    const fileRows = stmts.listAllFiles.all() as DbRow[];
    const fileProjectById = new Map<string, string>();
    for (const row of fileRows) {
      const fileId = String(row.file_id);
      const projectId = String(row.project_id);
      const artifactId = row.artifact_id === null || row.artifact_id === undefined ? null : String(row.artifact_id);
      const sha256 = String(row.sha256);
      const sizeBytes = Number(row.size_bytes);
      const parsed = UploadedFileRecordSchema.parse(JSON.parse(String(row.record_json)));
      const isInactive = parsed.status === 'rejected' || parsed.status === 'unsupported';
      if (
        !SOURCE_FILE_ID.test(fileId) ||
        !projectIds.has(projectId) ||
        (artifactId !== null ? !SAFE_ARTIFACT_ID.test(artifactId) : !isInactive) ||
        !SHA256_HEX.test(sha256) ||
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes < 0
      ) {
        throw new Error('Persisted source file identity or project reference is invalid');
      }
      if (
        parsed.fileId !== fileId ||
        parsed.projectId !== projectId ||
        parsed.sha256 !== sha256 ||
        parsed.sizeBytes !== sizeBytes
      ) {
        throw new Error('Persisted source file metadata mismatch');
      }
      fileProjectById.set(fileId, projectId);
    }

    const articleRows = this.db!.prepare('SELECT article_id, source_file_id FROM articles').all() as DbRow[];
    const articleProjectById = new Map<string, string>();
    for (const row of articleRows) {
      const sourceProject = fileProjectById.get(String(row.source_file_id));
      if (!sourceProject) {
        throw new Error('Persisted DOCX article reference is invalid');
      }
      articleProjectById.set(String(row.article_id), sourceProject);
    }

    const planRows = this.db!.prepare('SELECT plan_id, project_id, plan_json FROM issue_plans').all() as DbRow[];
    const planIds = new Set<string>();
    for (const row of planRows) {
      const plan = VersionedIssuePlanSchema.parse(JSON.parse(String(row.plan_json)));
      if (plan.planId !== String(row.plan_id) || plan.projectId !== String(row.project_id) || !projectIds.has(plan.projectId)) {
        throw new Error('Persisted issue plan reference is invalid');
      }
      planIds.add(plan.planId);
      for (const item of plan.articles) {
        if (articleProjectById.get(item.articleId) !== plan.projectId) {
          throw new Error('Persisted issue plan contains a foreign or missing article');
        }
        if (item.targetIssueFileId && fileProjectById.get(item.targetIssueFileId) !== plan.projectId) {
          throw new Error('Persisted issue plan contains a foreign layout target');
        }
      }
    }

    const hasIssuePlanTransitionsTable = Boolean(
      this.db!.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'issue_plan_transitions'").get(),
    );
    if (hasIssuePlanTransitionsTable) {
      const transitionRows = this.db!.prepare(
        'SELECT transition_id, plan_id, project_id, record_json FROM issue_plan_transitions',
      ).all() as DbRow[];
      for (const row of transitionRows) {
        const transition = IssuePlanTransitionAuditRecordSchema.parse(JSON.parse(String(row.record_json)));
        if (
          transition.transitionId !== String(row.transition_id) ||
          transition.planId !== String(row.plan_id) ||
          transition.projectId !== String(row.project_id) ||
          !projectIds.has(transition.projectId) ||
          !planIds.has(transition.planId)
        ) {
          throw new Error('Persisted issue plan transition reference is invalid');
        }
      }
    }

    const hasDesignDnaTable = Boolean(
      this.db!.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'design_dna_states'").get(),
    );
    if (hasDesignDnaTable) {
      const designDnaRows = this.db!.prepare('SELECT project_id, state_json FROM design_dna_states').all() as DbRow[];
      const seenDesignDnaProjectIds = new Set<string>();
      for (const row of designDnaRows) {
        const id = String(row.project_id);
        if (seenDesignDnaProjectIds.has(id)) {
          throw new Error(`Persisted Design DNA state contains duplicate project key: ${id}`);
        }
        const ownerProject = projectsById.get(id);
        if (!ownerProject) {
          throw new Error('Persisted Design DNA state project reference is invalid');
        }
        seenDesignDnaProjectIds.add(id);
        const state = PersistedProjectDesignDnaStateSchema.parse(JSON.parse(String(row.state_json)));
        const ownedIdmlReports = (stmts.listIdmlReportsByProject.all(id) as DbRow[]).map(
          (reportRow) => JSON.parse(String(reportRow.report_json)) as IdmlInspectionReport,
        );
        validatePersistedProjectDesignDnaState({
          projectId: ownerProject.projectId,
          publicationName: ownerProject.publicationTitle,
          isSampleData: ownerProject.isSampleData,
          ownedIdmlReports,
          state,
        });
      }
    }
  }

  private async migrateLegacyWorkspace(legacyManifestPath: string, dbPath: string): Promise<void> {
    const manifestStat = lstatSync(legacyManifestPath);
    if (
      !manifestStat.isFile() ||
      manifestStat.isSymbolicLink() ||
      manifestStat.nlink !== 1 ||
      (manifestStat.mode & 0o077) !== 0
    ) {
      throw new Error('Unsafe persisted project manifest');
    }
    if (manifestStat.size > this.maxManifestBytes) {
      throw new Error('Persisted project manifest exceeds the supported size limit');
    }
    const manifestFd = openSync(legacyManifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let manifestBytes: string;
    try {
      manifestBytes = readFileSync(manifestFd, 'utf8');
    } finally {
      closeSync(manifestFd);
    }
    const raw = JSON.parse(manifestBytes) as Partial<LegacyPersistedWorkspace>;
    if (
      raw.schemaVersion !== 1 ||
      !Array.isArray(raw.projects) ||
      !Array.isArray(raw.files) ||
      !Array.isArray(raw.idmlReports) ||
      !Array.isArray(raw.articles) ||
      !Array.isArray(raw.issuePlans) ||
      !Array.isArray(raw.designProfiles)
    ) {
      throw new Error('Invalid project workspace manifest');
    }

    const parsed: LegacyPersistedWorkspace = {
      schemaVersion: 1,
      projects: raw.projects.map((value) => ProjectRecordSchema.parse(value)),
      files: raw.files.map((value) => UploadedFileRecordSchema.parse(value)),
      idmlReports: raw.idmlReports.map(([id, value]) => [id, IdmlInspectionReportSchema.parse(value)]),
      articles: raw.articles.map(([id, value]) => [id, StructuredArticleSchema.parse(value)]),
      issuePlans: raw.issuePlans.map(([id, value]) => [id, VersionedIssuePlanSchema.parse(value)]),
      designProfiles: raw.designProfiles.map(([id, value]) => [id, DesignProfileSchema.parse(value)]),
      issueCompositions: (raw.issueCompositions ?? []).map(([id, value]) => [id, IssueCompositionRecordSchema.parse(value)]),
      ...(raw.issuePlanTransitions !== undefined
        ? { issuePlanTransitions: raw.issuePlanTransitions.map((value) => IssuePlanTransitionAuditRecordSchema.parse(value)) }
        : {}),
      designDnaStates: (raw.designDnaStates ?? []).map(([id, value]) => [id, PersistedProjectDesignDnaStateSchema.parse(value)]),
    };

    const projectIds = new Set(parsed.projects.map((project) => project.projectId));
    if (projectIds.size !== parsed.projects.length) {
      throw new Error('Persisted project manifest contains duplicate project IDs');
    }

    const filesById = new Map<string, UploadedFileRecord>();
    for (const file of parsed.files) {
      if (!SOURCE_FILE_ID.test(file.fileId) || !projectIds.has(file.projectId) || filesById.has(file.fileId)) {
        throw new Error('Persisted source file identity or project reference is invalid');
      }
      filesById.set(file.fileId, file);
    }

    const articlesById = new Map<string, StructuredArticle>();
    for (const [id, value] of parsed.idmlReports) {
      const source = filesById.get(id);
      if (id !== value.fileId || source?.kind !== 'idml' || source.sha256 !== value.sha256) {
        throw new Error('Persisted IDML report reference is invalid');
      }
    }
    for (const [id, value] of parsed.articles) {
      const source = filesById.get(value.sourceFileId);
      if (id !== value.articleId || source?.kind !== 'docx' || source.sha256 !== value.sourceSha256) {
        throw new Error('Persisted DOCX article reference is invalid');
      }
      articlesById.set(id, value);
    }
    for (const [id, value] of parsed.issuePlans) {
      if (id !== value.planId || !projectIds.has(value.projectId)) {
        throw new Error('Persisted issue plan reference is invalid');
      }
      for (const item of value.articles) {
        const article = articlesById.get(item.articleId);
        if (!article || filesById.get(article.sourceFileId)?.projectId !== value.projectId) {
          throw new Error('Persisted issue plan contains a foreign or missing article');
        }
        if (item.targetIssueFileId && filesById.get(item.targetIssueFileId)?.projectId !== value.projectId) {
          throw new Error('Persisted issue plan contains a foreign layout target');
        }
      }
    }
    for (const [id, value] of parsed.designProfiles) {
      if (!projectIds.has(id) || value.profileId.length === 0) {
        throw new Error('Persisted design profile reference is invalid');
      }
    }
    for (const [id, value] of parsed.issueCompositions) {
      if (id !== value.compositionId || !projectIds.has(value.projectId)) {
        throw new Error('Persisted composition reference is invalid');
      }
    }
    const projectsById = new Map(parsed.projects.map((project) => [project.projectId, project]));
    const planIds = new Set(parsed.issuePlans.map(([id]) => id));
    for (const transition of parsed.issuePlanTransitions ?? []) {
      if (!projectIds.has(transition.projectId) || !planIds.has(transition.planId)) {
        throw new Error('Persisted issue plan transition reference is invalid');
      }
    }
    const seenDesignDnaProjectIds = new Set<string>();
    for (const [id, value] of parsed.designDnaStates ?? []) {
      if (seenDesignDnaProjectIds.has(id)) {
        throw new Error(`Persisted Design DNA state contains duplicate project key: ${id}`);
      }
      const ownerProject = projectsById.get(id);
      if (!ownerProject) {
        throw new Error('Persisted Design DNA state project reference is invalid');
      }
      seenDesignDnaProjectIds.add(id);
      const ownedIdmlReports = parsed.idmlReports
        .map(([, report]) => report)
        .filter((report) => filesById.get(report.fileId)?.projectId === id);
      validatePersistedProjectDesignDnaState({
        projectId: ownerProject.projectId,
        publicationName: ownerProject.publicationTitle,
        isSampleData: ownerProject.isSampleData,
        ownedIdmlReports,
        state: value,
      });
    }

    const blobsDir = path.join(this.dataRoot, LEGACY_SOURCES_DIR);
    const activeLegacyFiles = parsed.files.filter(
      (file) => file.status !== 'rejected' && file.status !== 'unsupported',
    );
    if (activeLegacyFiles.length > 0) {
      const blobDirStat = lstatSync(blobsDir);
      if (!blobDirStat.isDirectory() || blobDirStat.isSymbolicLink() || (blobDirStat.mode & 0o077) !== 0) {
        throw new Error('Unsafe project source storage directory');
      }
    }

    const artifactStore = await this.ensureArtifactStoreLoaded();
    const artifactIdsByFileId = new Map<string, string | null>();
    for (const file of parsed.files) {
      if (file.status === 'rejected' || file.status === 'unsupported') {
        artifactIdsByFileId.set(file.fileId, null);
        continue;
      }
      const blobPath = path.join(blobsDir, `${file.fileId}.blob`);
      const blobStat = lstatSync(blobPath);
      if (!blobStat.isFile() || blobStat.isSymbolicLink() || blobStat.nlink !== 1 || (blobStat.mode & 0o077) !== 0) {
        throw new Error('Unsafe persisted source file');
      }
      // Verify legacy blob integrity before publishing.
      const blobFd = openSync(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      let actualSha256: string;
      let actualSize = 0;
      try {
        const opened = fstatSync(blobFd);
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== blobStat.dev || opened.ino !== blobStat.ino) {
          throw new Error('Unsafe persisted source file');
        }
        const hasher = crypto.createHash('sha256');
        const chunk = Buffer.allocUnsafe(64 * 1024);
        while (true) {
          const bytesRead = readSync(blobFd, chunk, 0, chunk.length, null);
          if (bytesRead === 0) break;
          hasher.update(chunk.subarray(0, bytesRead));
          actualSize += bytesRead;
        }
        actualSha256 = hasher.digest('hex');
      } finally {
        closeSync(blobFd);
      }
      if (actualSize !== file.sizeBytes || actualSha256 !== file.sha256) {
        throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
      }
      let artifact = artifactStore.findSourceBySha256Sync(file.projectId, file.sha256);
      if (!artifact) {
        artifact = await artifactStore.putSource({ projectId: file.projectId, sourceFilePath: blobPath });
      }
      if (artifact.sha256 !== file.sha256 || artifact.sizeBytes !== file.sizeBytes) {
        throw new Error(`Migrated source artifact integrity check failed: ${file.fileId}`);
      }
      artifactIdsByFileId.set(file.fileId, artifact.artifactId);
    }

    const tempDbPath = path.join(this.dataRoot, `.workspace-migrate-${crypto.randomUUID()}.sqlite`);
    const tempFd = openSync(
      tempDbPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
      0o600,
    );
    closeSync(tempFd);
    chmodSync(tempDbPath, 0o600);

    let tempDb: DatabaseSync | null = null;
    try {
      tempDb = new DatabaseSync(tempDbPath);
      tempDb.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL; PRAGMA journal_mode = WAL;');
      tempDb.exec('BEGIN IMMEDIATE;');
      try {
        tempDb.exec(WORKSPACE_SCHEMA_SQL);
        tempDb.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?)").run(WORKSPACE_SCHEMA_VERSION);
        const insertProject = tempDb.prepare('INSERT INTO projects(project_id, created_at, record_json) VALUES (?, ?, ?)');
        for (const project of parsed.projects) {
          insertProject.run(project.projectId, project.createdAt, JSON.stringify(project));
        }
        const insertFile = tempDb.prepare(
          'INSERT INTO files(file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        );
        for (const file of parsed.files) {
          insertFile.run(
            file.fileId,
            file.projectId,
            artifactIdsByFileId.get(file.fileId) ?? null,
            file.sha256,
            file.sizeBytes,
            file.kind,
            JSON.stringify(file),
          );
        }
        const insertReport = tempDb.prepare('INSERT INTO idml_reports(file_id, sha256, report_json) VALUES (?, ?, ?)');
        for (const [id, report] of parsed.idmlReports) {
          insertReport.run(id, report.sha256, JSON.stringify(report));
        }
        const insertArticle = tempDb.prepare(
          'INSERT INTO articles(article_id, source_file_id, source_sha256, article_json) VALUES (?, ?, ?, ?)',
        );
        for (const [id, article] of parsed.articles) {
          insertArticle.run(id, article.sourceFileId, article.sourceSha256, JSON.stringify(article));
        }
        const insertPlan = tempDb.prepare(
          'INSERT INTO issue_plans(plan_id, project_id, version, plan_json) VALUES (?, ?, ?, ?)',
        );
        for (const [id, plan] of parsed.issuePlans) {
          insertPlan.run(id, plan.projectId, plan.version, JSON.stringify(plan));
        }
        const insertPlanTransition = tempDb.prepare(
          'INSERT INTO issue_plan_transitions(transition_id, plan_id, project_id, record_json) VALUES (?, ?, ?, ?)',
        );
        for (const transition of parsed.issuePlanTransitions ?? []) {
          insertPlanTransition.run(
            transition.transitionId,
            transition.planId,
            transition.projectId,
            JSON.stringify(transition),
          );
        }
        const insertProfile = tempDb.prepare('INSERT INTO design_profiles(project_id, profile_json) VALUES (?, ?)');
        for (const [id, profile] of parsed.designProfiles) {
          insertProfile.run(id, JSON.stringify(profile));
        }
        const insertComposition = tempDb.prepare(
          'INSERT INTO issue_compositions(composition_id, project_id, job_id, request_digest, record_json) VALUES (?, ?, ?, ?, ?)',
        );
        for (const [id, composition] of parsed.issueCompositions) {
          insertComposition.run(id, composition.projectId, composition.jobId, composition.requestDigest, JSON.stringify(composition));
        }
        const insertDesignDna = tempDb.prepare(
          'INSERT INTO design_dna_states(project_id, state_json) VALUES (?, ?)',
        );
        for (const [id, state] of parsed.designDnaStates ?? []) {
          insertDesignDna.run(id, JSON.stringify(state));
        }
        tempDb.exec('COMMIT;');
      } catch (error) {
        try { tempDb.exec('ROLLBACK;'); } catch { /* ignore */ }
        throw error;
      }
      tempDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      tempDb.close();
      tempDb = null;

      try { if (existsSync(`${tempDbPath}-wal`)) unlinkSync(`${tempDbPath}-wal`); } catch { /* ignore */ }
      try { if (existsSync(`${tempDbPath}-shm`)) unlinkSync(`${tempDbPath}-shm`); } catch { /* ignore */ }
      chmodSync(tempDbPath, 0o600);
      renameSync(tempDbPath, dbPath);
      fsyncDirectorySync(this.dataRoot);
    } catch (error) {
      if (tempDb) {
        try { tempDb.close(); } catch { /* ignore */ }
      }
      try { if (existsSync(tempDbPath)) unlinkSync(tempDbPath); } catch { /* ignore */ }
      try { if (existsSync(`${tempDbPath}-wal`)) unlinkSync(`${tempDbPath}-wal`); } catch { /* ignore */ }
      try { if (existsSync(`${tempDbPath}-shm`)) unlinkSync(`${tempDbPath}-shm`); } catch { /* ignore */ }
      throw error;
    }

    // Legacy cleanup happens only after the migrated SQLite DB is durably published.
    try { unlinkSync(legacyManifestPath); } catch { /* best-effort */ }
    if (existsSync(blobsDir)) {
      try {
        for (const name of readdirSync(blobsDir)) {
          if (name.endsWith('.blob')) {
            unlinkSync(path.join(blobsDir, name));
          }
        }
        rmSync(blobsDir, { recursive: true, force: true });
      } catch { /* best-effort */ }
    }
    fsyncDirectorySync(this.dataRoot);
  }

  private async seedDemoWorkspace(): Promise<void> {
    const demoProjectId = 'project-demo-mizan';
    const now = new Date().toISOString();
    const demoProject: ProjectRecord = {
      projectId: demoProjectId,
      name: 'Mizan & Bellek — Sayı 49 Hazırlık (ÖRNEK VERİ)',
      publicationTitle: 'Mizan & Bellek Mimarlık ve Kültür Dergisi',
      issnOrCode: 'ISSN 2791-402X (DEMO)',
      createdAt: now,
      isSampleData: true,
    };
    const sampleProfile = getSampleDesignProfile();
    this.runWriteTransaction(() => {
      const stmts = this.requireStatements();
      stmts.insertProject.run(demoProject.projectId, demoProject.createdAt, JSON.stringify(demoProject));
      stmts.upsertDesignProfile.run(demoProject.projectId, JSON.stringify(sampleProfile));
    });

    const idmlBuf1 = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    const resIdml1 = await this.ingestBufferInternal(demoProjectId, 'sayi48_forma02_yetim_oykulu.idml', idmlBuf1, true);

    const idmlBuf2 = await buildSyntheticIdmlBuffer('threaded-story');
    await this.ingestBufferInternal(demoProjectId, 'sayi47_forma03_zincirli_akis.idml', idmlBuf2, true);

    const docxBuf1 = await buildSyntheticDocxBuffer('simple-article');
    const resDocx1 = await this.ingestBufferInternal(demoProjectId, 'makale01_anadolu_brutalizm.docx', docxBuf1, true);

    const docxBuf2 = await buildSyntheticDocxBuffer('complex-article');
    const resDocx2 = await this.ingestBufferInternal(demoProjectId, 'makale02_kursun_hurufat_soylesi.docx', docxBuf2, true);

    const pdfBuf = buildSampleSourceProofPdfBuffer();
    await this.ingestBufferInternal(demoProjectId, 'sayi48_s24_25_kaynak_prova.pdf', pdfBuf, true);

    const archetypes = getSampleArchetypes();
    const art1 = resDocx1.article!;
    const art2 = resDocx2.article!;

    const demoPlan: VersionedIssuePlan = {
      schemaVersion: SCHEMA_VERSION,
      planId: 'plan-demo-01',
      projectId: demoProjectId,
      publicationId: 'pub-demo-mizan',
      issueTitle: 'Sayı 49 — Kıyı, Beton ve Tipografik Bellek (ÖRNEK VERİ)',
      issueNumber: '49',
      version: 1,
      updatedAt: now,
      status: 'proposed',
      targetPageBudget: 64,
      articles: [
        {
          articleId: art1.articleId,
          position: 1,
          sectionLabel: 'Mimari Dosya',
          archetypeCandidates: ['sample-essay-two-col'],
          estimatedPages: estimateHeuristicPageRange(art1, archetypes[1]),
          targetIssueFileId: resIdml1.file.fileId,
          targetStoryId: 'u320',
          bindingStatus: 'inferred',
          locked: false,
          reviewRequired: true,
          notes: 'Örnek veri — u320 aktif gövde öyküsüne aday eşleştirme.',
        },
        {
          articleId: art2.articleId,
          position: 2,
          sectionLabel: 'Matbaa Tarihi Söyleşisi',
          archetypeCandidates: ['sample-interview-opener', 'sample-dossier-table-spread'],
          estimatedPages: estimateHeuristicPageRange(art2, archetypes[0]),
          targetIssueFileId: resIdml1.file.fileId,
          targetStoryId: 'u310',
          bindingStatus: 'inferred',
          locked: false,
          reviewRequired: true,
          notes: 'Tablo ve dipnot içerdiği için tasarımcı incelemesi zorunludur.',
        },
      ],
      createdBy: 'sample-seed',
      nativeLayoutVerified: false,
      isSampleData: true,
    };

    this.runWriteTransaction(() => {
      this.requireStatements().upsertIssuePlan.run(
        demoPlan.planId,
        demoPlan.projectId,
        demoPlan.version,
        JSON.stringify(demoPlan),
      );
    });
  }

  private prepareStatements(db: DatabaseSync): PreparedStatements {
    const hasDesignDnaTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'design_dna_states'").get(),
    );
    const hasIssuePlanTransitionsTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'issue_plan_transitions'").get(),
    );
    return {
      listProjects: db.prepare('SELECT project_id, record_json FROM projects ORDER BY rowid ASC'),
      getProject: db.prepare('SELECT record_json FROM projects WHERE project_id = ?'),
      insertProject: db.prepare('INSERT INTO projects(project_id, created_at, record_json) VALUES (?, ?, ?)'),
      listFilesByProject: db.prepare('SELECT record_json FROM files WHERE project_id = ? ORDER BY rowid ASC'),
      getFile: db.prepare('SELECT file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json FROM files WHERE file_id = ?'),
      countFilesByProject: db.prepare('SELECT COUNT(*) AS count FROM files WHERE project_id = ?'),
      insertFile: db.prepare(
        'INSERT INTO files(file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ),
      getIdmlReport: db.prepare('SELECT report_json FROM idml_reports WHERE file_id = ?'),
      listIdmlReportsByProject: db.prepare(
        'SELECT r.file_id, r.report_json FROM idml_reports r INNER JOIN files f ON r.file_id = f.file_id WHERE f.project_id = ?',
      ),
      countIdmlReportsByProject: db.prepare(
        'SELECT COUNT(*) AS count FROM idml_reports r INNER JOIN files f ON r.file_id = f.file_id WHERE f.project_id = ?',
      ),
      insertIdmlReport: db.prepare('INSERT INTO idml_reports(file_id, sha256, report_json) VALUES (?, ?, ?)'),
      getArticle: db.prepare('SELECT article_json FROM articles WHERE article_id = ?'),
      getArticleByFileId: db.prepare('SELECT article_json FROM articles WHERE source_file_id = ? LIMIT 1'),
      listArticlesByProject: db.prepare(
        'SELECT a.article_json FROM articles a INNER JOIN files f ON a.source_file_id = f.file_id WHERE f.project_id = ? ORDER BY a.rowid ASC',
      ),
      countArticlesByProject: db.prepare(
        'SELECT COUNT(*) AS count FROM articles a INNER JOIN files f ON a.source_file_id = f.file_id WHERE f.project_id = ?',
      ),
      insertArticle: db.prepare(
        'INSERT INTO articles(article_id, source_file_id, source_sha256, article_json) VALUES (?, ?, ?, ?)',
      ),
      getIssuePlan: db.prepare('SELECT plan_json FROM issue_plans WHERE plan_id = ?'),
      listIssuePlansByProject: db.prepare('SELECT plan_json FROM issue_plans WHERE project_id = ? ORDER BY rowid ASC'),
      countIssuePlansByProject: db.prepare('SELECT COUNT(*) AS count FROM issue_plans WHERE project_id = ?'),
      upsertIssuePlan: db.prepare(
        `INSERT INTO issue_plans(plan_id, project_id, version, plan_json) VALUES (?, ?, ?, ?)
         ON CONFLICT(plan_id) DO UPDATE SET project_id = excluded.project_id, version = excluded.version, plan_json = excluded.plan_json`,
      ),
      listIssuePlanTransitionsByPlan: hasIssuePlanTransitionsTable
        ? db.prepare('SELECT record_json FROM issue_plan_transitions WHERE plan_id = ? ORDER BY rowid ASC')
        : db.prepare('SELECT NULL AS record_json WHERE 0'),
      insertIssuePlanTransition: hasIssuePlanTransitionsTable
        ? db.prepare(
            'INSERT INTO issue_plan_transitions(transition_id, plan_id, project_id, record_json) VALUES (?, ?, ?, ?)',
          )
        : db.prepare('SELECT NULL WHERE 0'),
      getDesignProfile: db.prepare('SELECT profile_json FROM design_profiles WHERE project_id = ?'),
      upsertDesignProfile: db.prepare(
        `INSERT INTO design_profiles(project_id, profile_json) VALUES (?, ?)
         ON CONFLICT(project_id) DO UPDATE SET profile_json = excluded.profile_json`,
      ),
      getDesignDnaState: hasDesignDnaTable
        ? db.prepare('SELECT state_json FROM design_dna_states WHERE project_id = ?')
        : db.prepare('SELECT NULL AS state_json WHERE 0'),
      upsertDesignDnaState: hasDesignDnaTable
        ? db.prepare(
            `INSERT INTO design_dna_states(project_id, state_json) VALUES (?, ?)
             ON CONFLICT(project_id) DO UPDATE SET state_json = excluded.state_json`,
          )
        : db.prepare('SELECT NULL WHERE 0'),
      getIssueComposition: db.prepare('SELECT record_json FROM issue_compositions WHERE composition_id = ?'),
      listIssueCompositionsByProject: db.prepare(
        'SELECT record_json FROM issue_compositions WHERE project_id = ? ORDER BY rowid ASC',
      ),
      countIssueCompositionsByProject: db.prepare(
        'SELECT COUNT(*) AS count FROM issue_compositions WHERE project_id = ?',
      ),
      findCompositionByRequestDigest: db.prepare(
        'SELECT record_json FROM issue_compositions WHERE project_id = ? AND request_digest = ? LIMIT 1',
      ),
      findCompositionByJobId: db.prepare('SELECT record_json FROM issue_compositions WHERE job_id = ? LIMIT 1'),
      upsertIssueComposition: db.prepare(
        `INSERT INTO issue_compositions(composition_id, project_id, job_id, request_digest, record_json) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(composition_id) DO UPDATE SET record_json = excluded.record_json`,
      ),
      listAllFiles: db.prepare('SELECT file_id, project_id, artifact_id, sha256, size_bytes, kind, record_json FROM files ORDER BY rowid ASC'),
      getPersistedMetadataBytes: db.prepare(`
        SELECT
          (SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) FROM projects) +
          (SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) FROM files) +
          (SELECT COALESCE(SUM(LENGTH(CAST(report_json AS BLOB))), 0) FROM idml_reports) +
          (SELECT COALESCE(SUM(LENGTH(CAST(article_json AS BLOB))), 0) FROM articles) +
          (SELECT COALESCE(SUM(LENGTH(CAST(plan_json AS BLOB))), 0) FROM issue_plans) +
          (SELECT COALESCE(SUM(LENGTH(CAST(profile_json AS BLOB))), 0) FROM design_profiles) +
          (SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) FROM issue_compositions)${
            hasDesignDnaTable
              ? ' +\n          (SELECT COALESCE(SUM(LENGTH(CAST(state_json AS BLOB))), 0) FROM design_dna_states)'
              : ''
          }${
            hasIssuePlanTransitionsTable
              ? ' +\n          (SELECT COALESCE(SUM(LENGTH(CAST(record_json AS BLOB))), 0) FROM issue_plan_transitions)'
              : ''
          } AS total_bytes
      `),
    };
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
    const stmts = this.stmts;
    if (!stmts) {
      this.accountingReliable = false;
      this.accountingUnreliableReason = 'REPOSITORY_NOT_INITIALIZED';
      return;
    }

    const fileRows = stmts.listAllFiles.all() as DbRow[];
    const activeByArtifactId = new Map<string, { fileId: string; sizeBytes: number }>();
    const activeByFileId = new Map<string, { artifactId: string; sizeBytes: number }>();
    const inactiveByFileId = new Map<string, { sizeBytes: number }>();
    for (const row of fileRows) {
      const fileId = String(row.file_id);
      const sizeBytes = Number(row.size_bytes);
      const artifactId = row.artifact_id === null || row.artifact_id === undefined ? null : String(row.artifact_id);
      const record = JSON.parse(String(row.record_json)) as UploadedFileRecord;
      if (record.status === 'rejected' || record.status === 'unsupported' || artifactId === null) {
        inactiveByFileId.set(fileId, { sizeBytes });
      } else {
        activeByArtifactId.set(artifactId, { fileId, sizeBytes });
        activeByFileId.set(fileId, { artifactId, sizeBytes });
      }
    }

    let activeBytes = 0;
    let retainedLegacyBytes = 0;
    let retainedLegacyBlobCount = 0;
    let unreferencedBytes = 0;
    let unreferencedBlobCount = 0;
    let unreliableReason: SourceStorageAccountingUnreliableReason | null = null;
    const recordUnreliable = (reason: SourceStorageAccountingUnreliableReason) => {
      if (unreliableReason === null) unreliableReason = reason;
    };

    const seenActiveArtifactIds = new Set<string>();
    const seenInodes = new Set<string>();
    const sourceDirs = this.getSourceStorageDirectories();

    for (const blobsDir of sourceDirs) {
      let entries: string[];
      try {
        entries = readdirSync(blobsDir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && activeByArtifactId.size === 0) {
          continue;
        }
        this.accountingReliable = false;
        this.accountingUnreliableReason = 'SOURCE_STORAGE_DIRECTORY_UNREADABLE';
        return;
      }

      for (const entryName of entries) {
        const entryPath = path.join(blobsDir, entryName);
        let st;
        try {
          st = lstatSync(entryPath);
        } catch {
          recordUnreliable('SOURCE_STORAGE_ENTRY_STAT_FAILED');
          continue;
        }

        if (st.isSymbolicLink()) {
          recordUnreliable('UNEXPECTED_SYMLINK_IN_SOURCE_STORAGE');
          continue;
        }
        if (!st.isFile()) {
          recordUnreliable('UNEXPECTED_NON_REGULAR_ENTRY_IN_SOURCE_STORAGE');
          continue;
        }
        if (!entryName.endsWith('.blob')) {
          recordUnreliable('UNEXPECTED_NON_BLOB_ENTRY_IN_SOURCE_STORAGE');
          continue;
        }
        if (st.nlink !== 1) {
          recordUnreliable('HARD_LINKED_SOURCE_BLOB_DETECTED');
          continue;
        }
        if (!Number.isSafeInteger(st.size) || st.size < 0) {
          recordUnreliable('INVALID_SOURCE_BLOB_SIZE_METADATA');
          continue;
        }
        if (st.ino !== 0) {
          const inodeKey = `${st.dev}:${st.ino}`;
          if (seenInodes.has(inodeKey)) {
            recordUnreliable('DUPLICATE_INODE_SOURCE_BLOB_DETECTED');
            continue;
          }
          seenInodes.add(inodeKey);
        }

        const stem = entryName.slice(0, -'.blob'.length);
        const activeByArt = activeByArtifactId.get(stem);
        if (activeByArt !== undefined) {
          if (st.size !== activeByArt.sizeBytes) {
            recordUnreliable('ACTIVE_BLOB_METADATA_INCONSISTENCY');
          }
          activeBytes += st.size;
          seenActiveArtifactIds.add(stem);
          continue;
        }

        const inactiveRecord = inactiveByFileId.get(stem);
        if (inactiveRecord !== undefined) {
          retainedLegacyBytes += st.size;
          retainedLegacyBlobCount += 1;
          if (st.size !== inactiveRecord.sizeBytes) {
            recordUnreliable('RETAINED_LEGACY_BLOB_SIZE_MISMATCH');
          }
          continue;
        }

        if (activeByFileId.has(stem)) {
          unreferencedBytes += st.size;
          unreferencedBlobCount += 1;
          recordUnreliable('MANIFEST_ACTIVE_BLOB_STATE_MISMATCH');
          continue;
        }

        unreferencedBytes += st.size;
        unreferencedBlobCount += 1;
      }
    }

    if (seenActiveArtifactIds.size !== activeByArtifactId.size) {
      recordUnreliable('ACTIVE_BLOB_MISSING_ON_DISK');
    }

    const total = activeBytes + retainedLegacyBytes + unreferencedBytes;
    if (
      !Number.isSafeInteger(activeBytes) ||
      !Number.isSafeInteger(retainedLegacyBytes) ||
      !Number.isSafeInteger(unreferencedBytes) ||
      !Number.isSafeInteger(total)
    ) {
      recordUnreliable('STORAGE_ACCOUNTING_OVERFLOW');
    }

    this.activeBlobBytes = activeBytes;
    this.activeFileCount = activeByArtifactId.size;
    this.retainedLegacyBlobBytes = retainedLegacyBytes;
    this.retainedLegacyBlobCount = retainedLegacyBlobCount;
    this.unreferencedBlobBytes = unreferencedBytes;
    this.unreferencedBlobCount = unreferencedBlobCount;
    this.accountingReliable = unreliableReason === null;
    this.accountingUnreliableReason = unreliableReason;
  }

  private assertWorkspaceQuota(incomingBytes: number): void {
    if (this.persistenceUncertain) {
      throw new Error('PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED');
    }
    if (!this.accountingReliable) {
      throw new Error(
        `CALISMA_ALANI_DEPOLAMA_MUHASEBESI_GUVENILIR_DEGIL: Kaynak depolama muhasebesi doğrulanamadı (${this.accountingUnreliableReason ?? 'UNKNOWN'}); yeni depolama artıran yazmalar durduruldu.`,
      );
    }
    if (this.activeFileCount + 1 > this.maxStoredFiles) {
      throw new Error(
        `CALISMA_ALANI_DOSYA_LIMITI_ASILDI: Çalışma alanında en fazla ${this.maxStoredFiles} kaynak dosya saklanabilir.`,
      );
    }
    const totalAccountedBytes = this.activeBlobBytes + this.retainedLegacyBlobBytes + this.unreferencedBlobBytes;
    if (
      !Number.isSafeInteger(totalAccountedBytes) ||
      !Number.isSafeInteger(incomingBytes) ||
      incomingBytes < 0 ||
      totalAccountedBytes > Number.MAX_SAFE_INTEGER - incomingBytes
    ) {
      this.accountingReliable = false;
      this.accountingUnreliableReason = 'STORAGE_ACCOUNTING_OVERFLOW';
      throw new Error(
        'CALISMA_ALANI_DEPOLAMA_MUHASEBESI_GUVENILIR_DEGIL: Kaynak depolama muhasebesi doğrulanamadı (STORAGE_ACCOUNTING_OVERFLOW); yeni depolama artıran yazmalar durduruldu.',
      );
    }
    if (totalAccountedBytes + incomingBytes > this.maxStoredBytes) {
      throw new Error(
        `CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI: Çalışma alanı depolama kotası (${this.maxStoredBytes} bayt) aşıldı.`,
      );
    }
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
    this.assertWritable();
    const stmts = this.requireStatements();
    if (!stmts.getProject.get(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }
    if (artifact.kind !== 'source' || artifact.projectId !== projectId || !SAFE_ARTIFACT_ID.test(artifact.artifactId)) {
      throw new Error('PERSISTED_SOURCE_INTEGRITY_MISMATCH');
    }

    const sanitizedName = sanitizeFilename(originalName);
    const lower = sanitizedName.toLowerCase();
    if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
      throw new Error(
        `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
      );
    }

    const resolveBytesForParsing = async (): Promise<Buffer> => {
      if (source?.bytes) return source.bytes;
      if (source?.sourceFilePath) return readPrivateSourceFileSync(source.sourceFilePath);
      const store = this.resolveArtifactStoreForId(artifact.artifactId);
      if (!store) throw new Error('Artifact store is unavailable');
      return store.read(artifact.artifactId);
    };

    if (lower.endsWith('.pdf')) {
      const hasValidPdfHeader = source?.bytes
        ? source.bytes.length >= 5 && source.bytes.subarray(0, 5).toString('ascii') === '%PDF-'
        : source?.sourceFilePath
          ? sniffPdfHeaderFromFile(source.sourceFilePath)
          : (await resolveBytesForParsing()).subarray(0, 5).toString('ascii') === '%PDF-';
      if (!hasValidPdfHeader) {
        throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
      }
    }
    if (lower.endsWith('.png')) {
      const hasValidPngHeader = source?.bytes
        ? source.bytes.length >= PNG_MAGIC.length && source.bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
        : source?.sourceFilePath
          ? sniffPngHeaderFromFile(source.sourceFilePath)
          : (await resolveBytesForParsing()).subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
      if (!hasValidPngHeader) {
        throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
      }
    }
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      const hasValidJpegHeader = source?.bytes
        ? source.bytes.length >= JPEG_MAGIC.length && source.bytes.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)
        : source?.sourceFilePath
          ? sniffJpegHeaderFromFile(source.sourceFilePath)
          : (await resolveBytesForParsing()).subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC);
      if (!hasValidJpegHeader) {
        throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
      }
    }

    const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
    const uploadedAt = new Date().toISOString();
    const sha256 = artifact.sha256;
    const sizeBytes = artifact.sizeBytes;

    const persistFile = (
      record: UploadedFileRecord,
      artifactId: string | null,
      extras?: { idmlReport?: IdmlInspectionReport; article?: StructuredArticle },
    ) => {
      this.runWriteTransaction(() => {
        const s = this.requireStatements();
        s.insertFile.run(
          record.fileId,
          record.projectId,
          artifactId,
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
      if (artifactId !== null) {
        this.activeBlobBytes += record.sizeBytes;
        this.activeFileCount += 1;
      }
    };

    if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'unsupported',
        mimeType: 'application/x-indesign',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'unsupported',
        proofKind: 'none',
        statusMessage:
          'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
        isSampleData,
      };
      persistFile(record, null);
      return { file: record };
    }

    if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
      try {
        const buffer = await resolveBytesForParsing();
        const report = await inspectIdmlBuffer(buffer, {
          fileId,
          fileName: sanitizedName,
          isSampleData,
        });
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'idml',
          mimeType: 'application/vnd.adobe.indesign-idml-package',
          sizeBytes,
          sha256,
          uploadedAt,
          status: report.status,
          proofKind: 'approximate-structural-idml',
          statusMessage:
            report.findings.length > 0
              ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
              : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
          isSampleData,
        };
        persistFile(record, artifact.artifactId, { idmlReport: report });
        const designDnaExtraction = this.runAutoDesignDnaExtraction(projectId, isSampleData, report);
        return { file: record, idmlReport: report, designDnaExtraction };
      } catch (err) {
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'idml',
          mimeType: 'application/octet-stream',
          sizeBytes,
          sha256,
          uploadedAt,
          status: 'rejected',
          proofKind: 'none',
          statusMessage: (err as Error).message,
          isSampleData,
        };
        persistFile(record, null);
        throw err;
      }
    }

    if (lower.endsWith('.docx')) {
      try {
        const buffer = await resolveBytesForParsing();
        const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
        const article = await parseDocxBuffer(buffer, {
          articleId,
          sourceFileId: fileId,
          fileName: sanitizedName,
          isSampleData,
        });
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes,
          sha256,
          uploadedAt,
          status: article.lossAccounting.unsupportedBlocks > 0 ? 'partially-parsed' : 'parsed',
          proofKind: 'none',
          statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
          isSampleData,
        };
        persistFile(record, artifact.artifactId, { article });
        return { file: record, article };
      } catch (err) {
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'docx',
          mimeType: 'application/octet-stream',
          sizeBytes,
          sha256,
          uploadedAt,
          status: 'rejected',
          proofKind: 'none',
          statusMessage: (err as Error).message,
          isSampleData,
        };
        persistFile(record, null);
        throw err;
      }
    }

    if (lower.endsWith('.pdf')) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'pdf',
        mimeType: 'application/pdf',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'parsed',
        proofKind: 'source-proof-pdf',
        statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
        isSampleData,
      };
      persistFile(record, artifact.artifactId);
      return { file: record };
    }

    if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      const mimeType = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'image',
        mimeType,
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'parsed',
        proofKind: 'none',
        statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
        isSampleData,
      };
      persistFile(record, artifact.artifactId);
      return { file: record };
    }

    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`,
    );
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
    const stmts = this.requireStatements();
    if (!stmts.getProject.get(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }

    const sanitizedName = sanitizeFilename(originalName);
    const lower = sanitizedName.toLowerCase();
    if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
      throw new Error(
        `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
      );
    }
    if (lower.endsWith('.pdf') && !sniffPdfHeaderFromFile(sourceFilePath)) {
      throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
    }
    if (lower.endsWith('.png') && !sniffPngHeaderFromFile(sourceFilePath)) {
      throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
    }
    if ((lower.endsWith('.jpg') || lower.endsWith('.jpeg')) && !sniffJpegHeaderFromFile(sourceFilePath)) {
      throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
    }

    const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
    const uploadedAt = new Date().toISOString();

    if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
      const { sha256, sizeBytes } = hashPrivateSourceFileSync(sourceFilePath);
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'unsupported',
        mimeType: 'application/x-indesign',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'unsupported',
        proofKind: 'none',
        statusMessage:
          'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
        isSampleData,
      };
      this.persistMetadataOnlyFile(record);
      return { file: record };
    }

    if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
      const buffer = readPrivateSourceFileSync(sourceFilePath);
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      const sizeBytes = buffer.byteLength;
      let report: IdmlInspectionReport;
      try {
        report = await inspectIdmlBuffer(buffer, {
          fileId,
          fileName: sanitizedName,
          isSampleData,
        });
      } catch (err) {
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'idml',
          mimeType: 'application/octet-stream',
          sizeBytes,
          sha256,
          uploadedAt,
          status: 'rejected',
          proofKind: 'none',
          statusMessage: (err as Error).message,
          isSampleData,
        };
        this.persistMetadataOnlyFile(record);
        throw err;
      }
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'idml',
        mimeType: 'application/vnd.adobe.indesign-idml-package',
        sizeBytes,
        sha256,
        uploadedAt,
        status: report.status,
        proofKind: 'approximate-structural-idml',
        statusMessage:
          report.findings.length > 0
            ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
            : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
        isSampleData,
      };
      const artifact = await this.publishAndPersistAcceptedSource(projectId, record, { sourceFilePath }, { idmlReport: report }, targetArtifactStore);
      const designDnaExtraction = this.runAutoDesignDnaExtraction(projectId, isSampleData, report);
      return { file: record, idmlReport: report, artifact, designDnaExtraction };
    }

    if (lower.endsWith('.docx')) {
      const buffer = readPrivateSourceFileSync(sourceFilePath);
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      const sizeBytes = buffer.byteLength;
      const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
      let article: StructuredArticle;
      try {
        article = await parseDocxBuffer(buffer, {
          articleId,
          sourceFileId: fileId,
          fileName: sanitizedName,
          isSampleData,
        });
      } catch (err) {
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'docx',
          mimeType: 'application/octet-stream',
          sizeBytes,
          sha256,
          uploadedAt,
          status: 'rejected',
          proofKind: 'none',
          statusMessage: (err as Error).message,
          isSampleData,
        };
        this.persistMetadataOnlyFile(record);
        throw err;
      }
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes,
        sha256,
        uploadedAt,
        status: article.lossAccounting.unsupportedBlocks > 0 ? 'partially-parsed' : 'parsed',
        proofKind: 'none',
        statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
        isSampleData,
      };
      const artifact = await this.publishAndPersistAcceptedSource(projectId, record, { sourceFilePath }, { article }, targetArtifactStore);
      return { file: record, article, artifact };
    }

    const { sha256, sizeBytes } = hashPrivateSourceFileSync(sourceFilePath);
    if (lower.endsWith('.pdf')) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'pdf',
        mimeType: 'application/pdf',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'parsed',
        proofKind: 'source-proof-pdf',
        statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
        isSampleData,
      };
      const artifact = await this.publishAndPersistAcceptedSource(projectId, record, { sourceFilePath }, undefined, targetArtifactStore);
      return { file: record, artifact };
    }

    if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      const mimeType = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'image',
        mimeType,
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'parsed',
        proofKind: 'none',
        statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
        isSampleData,
      };
      const artifact = await this.publishAndPersistAcceptedSource(projectId, record, { sourceFilePath }, undefined, targetArtifactStore);
      return { file: record, artifact };
    }

    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`,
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
    this.assertWritable();
    const stmts = this.requireStatements();
    if (!stmts.getProject.get(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }

    const sanitizedName = sanitizeFilename(originalName);
    const lower = sanitizedName.toLowerCase();
    if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
      throw new Error(
        `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`,
      );
    }
    if (lower.endsWith('.pdf') && (buffer.length < 5 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-')) {
      throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
    }
    if (lower.endsWith('.png') && (buffer.length < PNG_MAGIC.length || !buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC))) {
      throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
    }
    if ((lower.endsWith('.jpg') || lower.endsWith('.jpeg')) && (buffer.length < JPEG_MAGIC.length || !buffer.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC))) {
      throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
    }

    const immutableBytes = Buffer.from(buffer);
    const sha256 = crypto.createHash('sha256').update(immutableBytes).digest('hex');
    const sizeBytes = immutableBytes.byteLength;
    const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
    const uploadedAt = new Date().toISOString();

    if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'unsupported',
        mimeType: 'application/x-indesign',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'unsupported',
        proofKind: 'none',
        statusMessage:
          'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
        isSampleData,
      };
      this.persistMetadataOnlyFile(record);
      return { file: record };
    }

    if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
      let report: IdmlInspectionReport;
      try {
        report = await inspectIdmlBuffer(immutableBytes, {
          fileId,
          fileName: sanitizedName,
          isSampleData,
        });
      } catch (err) {
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'idml',
          mimeType: 'application/octet-stream',
          sizeBytes,
          sha256,
          uploadedAt,
          status: 'rejected',
          proofKind: 'none',
          statusMessage: (err as Error).message,
          isSampleData,
        };
        this.persistMetadataOnlyFile(record);
        throw err;
      }
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'idml',
        mimeType: 'application/vnd.adobe.indesign-idml-package',
        sizeBytes,
        sha256,
        uploadedAt,
        status: report.status,
        proofKind: 'approximate-structural-idml',
        statusMessage:
          report.findings.length > 0
            ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
            : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
        isSampleData,
      };
      await this.publishAndPersistAcceptedSource(projectId, record, { bytes: immutableBytes }, { idmlReport: report });
      const designDnaExtraction = this.runAutoDesignDnaExtraction(projectId, isSampleData, report);
      return { file: record, idmlReport: report, designDnaExtraction };
    }

    if (lower.endsWith('.docx')) {
      const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
      let article: StructuredArticle;
      try {
        article = await parseDocxBuffer(immutableBytes, {
          articleId,
          sourceFileId: fileId,
          fileName: sanitizedName,
          isSampleData,
        });
      } catch (err) {
        const record: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'docx',
          mimeType: 'application/octet-stream',
          sizeBytes,
          sha256,
          uploadedAt,
          status: 'rejected',
          proofKind: 'none',
          statusMessage: (err as Error).message,
          isSampleData,
        };
        this.persistMetadataOnlyFile(record);
        throw err;
      }
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes,
        sha256,
        uploadedAt,
        status: article.lossAccounting.unsupportedBlocks > 0 ? 'partially-parsed' : 'parsed',
        proofKind: 'none',
        statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
        isSampleData,
      };
      await this.publishAndPersistAcceptedSource(projectId, record, { bytes: immutableBytes }, { article });
      return { file: record, article };
    }

    if (lower.endsWith('.pdf')) {
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'pdf',
        mimeType: 'application/pdf',
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'parsed',
        proofKind: 'source-proof-pdf',
        statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
        isSampleData,
      };
      await this.publishAndPersistAcceptedSource(projectId, record, { bytes: immutableBytes });
      return { file: record };
    }

    if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      const mimeType = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
      const record: UploadedFileRecord = {
        fileId,
        projectId,
        originalName,
        sanitizedName,
        kind: 'image',
        mimeType,
        sizeBytes,
        sha256,
        uploadedAt,
        status: 'parsed',
        proofKind: 'none',
        statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
        isSampleData,
      };
      await this.publishAndPersistAcceptedSource(projectId, record, { bytes: immutableBytes });
      return { file: record };
    }

    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`,
    );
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
  getDesignDnaSummary(projectId: string, eraId?: string): ProjectDesignDnaSummary | null {
    if (!this.hasProject(projectId)) return null;
    const state = this.getDesignDnaState(projectId);
    if (!state) return null;
    return buildProjectDesignDnaSummary(state, eraId);
  }

  /** Strictly read-only: builds and validates a DesignDnaConstraintBundle without mutating state. */
  buildProjectDesignDnaBundle(projectId: string, eraId?: string): DesignDnaConstraintBundle | null {
    const project = this.getProject(projectId);
    if (!project || project.isSampleData) return null;
    const state = this.getDesignDnaState(projectId);
    if (!state) return null;
    return buildProjectDesignDnaConstraintBundle({
      projectId,
      publicationName: project.publicationTitle,
      state,
      eraId,
    });
  }

  extractDesignDna(
    projectId: string,
    options?: { eraId?: string; eraLabel?: string }
  ): { designProfile: DesignProfile; designDna: ProjectDesignDnaSummary } {
    this.assertWritable();
    const project = this.getProject(projectId);
    if (!project) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }
    if (project.isSampleData) {
      throw new Error(
        'ORNEK_PROJE_SALT_OKUNUR: Örnek proje üzerinde Tasarım DNA çıkarımı çalıştırılamaz.'
      );
    }
    const stmts = this.requireStatements();
    const profileRow = stmts.getDesignProfile.get(projectId) as DbRow | undefined;
    if (!profileRow) {
      throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}"`);
    }
    const existingProfile = JSON.parse(String(profileRow.profile_json)) as DesignProfile;
    const reports = (stmts.listIdmlReportsByProject.all(projectId) as DbRow[]).map(
      (row) => JSON.parse(String(row.report_json)) as IdmlInspectionReport,
    );

    const { state, designProfile } = extractProjectDesignDna({
      projectId,
      publicationName: project.publicationTitle,
      reports,
      existingProfile,
      existingState: this.getDesignDnaState(projectId),
      eraId: options?.eraId,
      eraLabel: options?.eraLabel,
    });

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
    input: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ) {
    const project = this.getProject(projectId);
    if (!project) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
    }
    if (project.isSampleData) {
      throw new Error('ORNEK_PROJE_SALT_OKUNUR: Örnek proje kuralları değiştirilemez.');
    }
    const stmts = this.requireStatements();
    const state = this.getDesignDnaState(projectId);
    const profileRow = stmts.getDesignProfile.get(projectId) as DbRow | undefined;
    if (!state || !profileRow) {
      throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
    }
    const existingProfile = JSON.parse(String(profileRow.profile_json)) as DesignProfile;
    assertDesignDnaStateVersion(state, input.expectedStateVersion);

    const store = ArchetypeLibraryStore.fromJSON(state.library);
    const updatedRule = store.reviewRule(ruleId, {
      decision: input.decision,
      actorId: input.actorId,
      reason: input.reason,
      expectedEraId: input.expectedEraId ?? state.activeEraId,
    });
    const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
      ...state,
      stateVersion: state.stateVersion + 1,
      library: store.toJSON(),
    });
    const nextProfile = syncDesignProfileFromLibrary({
      existingProfile,
      state: nextState,
    });

    this.runWriteTransaction(() => {
      const s = this.requireStatements();
      s.upsertDesignDnaState.run(projectId, JSON.stringify(nextState));
      s.upsertDesignProfile.run(projectId, JSON.stringify(nextProfile));
    });

    return {
      rule: updatedRule,
      designProfile: nextProfile,
      designDna: buildProjectDesignDnaSummary(nextState, input.expectedEraId ?? nextState.activeEraId),
    };
  }

  reviewDesignDnaArchetype(
    projectId: string,
    archetypeId: string,
    input: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ) {
    const project = this.getProject(projectId);
    if (!project) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
    }
    if (project.isSampleData) {
      throw new Error('ORNEK_PROJE_SALT_OKUNUR: Örnek proje arketipleri değiştirilemez.');
    }
    const stmts = this.requireStatements();
    const state = this.getDesignDnaState(projectId);
    const profileRow = stmts.getDesignProfile.get(projectId) as DbRow | undefined;
    if (!state || !profileRow) {
      throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
    }
    const existingProfile = JSON.parse(String(profileRow.profile_json)) as DesignProfile;
    assertDesignDnaStateVersion(state, input.expectedStateVersion);

    const store = ArchetypeLibraryStore.fromJSON(state.library);
    const updatedArchetype = store.reviewArchetype(archetypeId, {
      decision: input.decision,
      actorId: input.actorId,
      reason: input.reason,
      expectedEraId: input.expectedEraId ?? state.activeEraId,
    });
    const nextState: PersistedProjectDesignDnaState = PersistedProjectDesignDnaStateSchema.parse({
      ...state,
      stateVersion: state.stateVersion + 1,
      library: store.toJSON(),
    });
    const nextProfile = syncDesignProfileFromLibrary({
      existingProfile,
      state: nextState,
    });

    this.runWriteTransaction(() => {
      const s = this.requireStatements();
      s.upsertDesignDnaState.run(projectId, JSON.stringify(nextState));
      s.upsertDesignProfile.run(projectId, JSON.stringify(nextProfile));
    });

    return {
      archetype: updatedArchetype,
      designProfile: nextProfile,
      designDna: buildProjectDesignDnaSummary(nextState, input.expectedEraId ?? nextState.activeEraId),
    };
  }

  recordDesignDnaOverride(
    projectId: string,
    input: {
      articleId?: string;
      targetDesignEraId: string;
      selectedDesignEraId: string;
      selectedArchetypeId: string;
      actorId: string;
      reason: string;
      overrideKind?: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
      expectedStateVersion: number;
    }
  ): {
    trace: EditorialOverrideTrace;
    chainVerification: { valid: true; count: number } | { valid: false; error: string };
    designDna: ProjectDesignDnaSummary;
  } {
    this.assertWritable();
    const project = this.getProject(projectId);
    if (!project) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
    }
    if (project.isSampleData) {
      throw new Error('ORNEK_PROJE_SALT_OKUNUR: Örnek proje üzerinde editoryal değişiklik kaydedilemez.');
    }
    const state = this.getDesignDnaState(projectId);
    if (!state) {
      throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
    }
    assertDesignDnaStateVersion(state, input.expectedStateVersion);

    let article: StructuredArticle | undefined;
    if (input.articleId) {
      const candidate = this.getArticle(input.articleId);
      const sourceFile = candidate ? this.getFile(candidate.sourceFileId) : undefined;
      if (!candidate || sourceFile?.projectId !== projectId) {
        throw new Error(`MAKALE_BULUNAMADI: "${input.articleId}" bu projede bulunamadı.`);
      }
      article = candidate;
    }

    const { state: nextState, trace, chainVerification } = appendProjectEditorialOverride({
      state,
      expectedStateVersion: input.expectedStateVersion,
      article,
      targetDesignEraId: input.targetDesignEraId,
      selectedDesignEraId: input.selectedDesignEraId,
      selectedArchetypeId: input.selectedArchetypeId,
      actorId: input.actorId,
      reason: input.reason,
      overrideKind: input.overrideKind,
    });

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

type CompositionV2 = ReturnType<typeof IssueCompositionRecordV2Schema.parse>;
function sameCompositionIdentity(a: CompositionV2, b: CompositionV2): boolean {
  return (
    a.compositionId === b.compositionId &&
    a.jobId === b.jobId &&
    a.projectId === b.projectId &&
    a.planId === b.planId &&
    a.planVersion === b.planVersion &&
    a.idmlSourceFileId === b.idmlSourceFileId &&
    a.idmlSourceSha256 === b.idmlSourceSha256 &&
    JSON.stringify(a.articles) === JSON.stringify(b.articles) &&
    a.requestDigest === b.requestDigest
  );
}

function canAdvanceComposition(
  from: CompositionV2['lifecycleStatus'],
  to: CompositionV2['lifecycleStatus'],
): boolean {
  if (from === to) return true;
  const transitions: Record<CompositionV2['lifecycleStatus'], readonly CompositionV2['lifecycleStatus'][]> = {
    queued: ['running', 'reconciliation-required', 'failed'],
    running: ['artifacts-published', 'reconciliation-required', 'failed'],
    'artifacts-published': ['completed', 'reconciliation-required'],
    'reconciliation-required': ['artifacts-published', 'completed', 'failed'],
    completed: [],
    failed: [],
  };
  return transitions[from].includes(to);
}
