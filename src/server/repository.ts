import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { constants as fsConstants, existsSync, openSync, closeSync, readFileSync, lstatSync, fstatSync, readdirSync } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink, type FileHandle } from 'node:fs/promises';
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

interface PersistedWorkspace {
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

const SOURCE_FILE_ID = /^file-[a-f0-9]{8}$/;
const MAX_WORKSPACE_MANIFEST_BYTES = 64 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DEFAULT_MAX_BLOB_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_WORKSPACE_STORED_FILES = 256;
const DEFAULT_MAX_WORKSPACE_STORED_BYTES = 256 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export type ProjectRepositoryAccessMode = 'read-write' | 'read-only';

export interface ProjectRepositoryOptions {
  maxBlobCacheBytes?: number;
  accessMode?: ProjectRepositoryAccessMode;
}

export interface ProjectRepositoryLimits extends ProjectRepositoryOptions {
  maxStoredFiles?: number;
  maxStoredBytes?: number;
  maxManifestBytes?: number;
}

export class WorkspaceNotInitializedError extends Error {
  readonly code = 'WORKSPACE_NOT_INITIALIZED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceNotInitializedError';
  }
}

export type ProjectRepositoryFaultStage =
  | 'manifest-write'
  | 'manifest-rename'
  | 'manifest-directory-fsync'
  | 'blob-cleanup';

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
  /** Regular .blob bytes belonging to active, accessible manifest records. */
  activeBytes: number;
  /** Regular .blob bytes belonging to manifest-linked rejected/unsupported legacy records. */
  retainedLegacyBytes: number;
  /** Regular .blob bytes not linked to any manifest record (orphans, failed cleanup, uncertain durability). */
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
  /**
   * Supported writer concurrency model: single-process, single-ProjectRepository-instance writer
   * ownership per projectsRoot. No cross-process writer lock is implemented or claimed; concurrent
   * calls within the same ProjectRepository instance serialize across the write queue and the
   * shared initialization promise.
   */
  writerConcurrencyModel: 'single-process-single-repository-instance';
}

/**
 * Local durable project repository (`projects-v1`).
 *
 * Writer concurrency model: single-process, single-`ProjectRepository`-instance writer ownership
 * per `dataRoot`. Concurrent `ingestBuffer()` calls on the same instance serialize at startup via
 * `initializationPromise` and execute quota checks, blob writes, manifest persistence, and
 * incremental byte accounting inside non-yielding synchronous critical sections. Cross-process
 * concurrent writes to the same `dataRoot` are not coordinated by a filesystem lock and are not
 * claimed to enforce cross-process storage quotas.
 *
 * Read-only consumers (such as the STDIO MCP facade) MUST open the repository with
 * `{ accessMode: 'read-only' }`, which loads an already-initialized workspace without creating
 * directories, repairing permissions, seeding sample data, or persisting manifests, and rejects
 * all write operations with `REPOSITORY_READ_ONLY`.
 */
export class ProjectRepository {
  private projects = new Map<string, ProjectRecord>();
  private files = new Map<string, UploadedFileRecord>();
  private blobCache = new Map<string, Buffer>();
  private blobCacheBytes = 0;
  private readonly maxBlobCacheBytes: number;
  private idmlReports = new Map<string, IdmlInspectionReport>();
  private articles = new Map<string, StructuredArticle>();
  private issuePlans = new Map<string, VersionedIssuePlan>();
  private designProfiles = new Map<string, DesignProfile>();
  private issueCompositions = new Map<string, IssueCompositionRecord>();
  private issuePlanTransitions: IssuePlanTransitionAuditRecord[] = [];
  private designDnaStates = new Map<string, PersistedProjectDesignDnaState>();
  private derivedArchetypeCache = new Map<string, { sha256: string; archetypes: LayoutArchetype[] }>();
  private committedWorkspace: PersistedWorkspace | null = null;
  private activeFileIds = new Set<string>();
  private committedActiveFileIds = new Set<string>();
  private activeBlobBytes = 0;
  private committedActiveBlobBytes = 0;
  private retainedLegacyBlobBytes = 0;
  private retainedLegacyBlobCount = 0;
  private unreferencedBlobBytes = 0;
  private unreferencedBlobCount = 0;
  private accountingReliable = false;
  private accountingUnreliableReason: SourceStorageAccountingUnreliableReason | null = null;
  private persistenceUncertain = false;
  private initialized = false;
  private initializing = false;
  private initializationPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private dataRoot: string;
  private readonly maxStoredFiles: number;
  private readonly maxStoredBytes: number;
  private readonly maxManifestBytes: number;
  private readonly accessModeValue: ProjectRepositoryAccessMode;

  constructor(
    dataRoot = path.join(os.homedir(), '.local', 'share', 'folioweave', 'projects-v1'),
    private readonly fault?: (stage: ProjectRepositoryFaultStage) => void | Promise<void>,
    limits: ProjectRepositoryLimits = {},
  ) {
    if (!path.isAbsolute(dataRoot)) throw new Error('Project data root must be absolute');
    this.dataRoot = path.resolve(dataRoot);
    const configuredLimit = limits.maxBlobCacheBytes ?? DEFAULT_MAX_BLOB_CACHE_BYTES;
    if (!Number.isFinite(configuredLimit) || configuredLimit < 0) {
      throw new Error('Blob cache byte limit must be a non-negative finite number');
    }
    this.maxBlobCacheBytes = Math.floor(configuredLimit);
    this.maxStoredFiles = limits.maxStoredFiles ?? DEFAULT_MAX_WORKSPACE_STORED_FILES;
    this.maxStoredBytes = limits.maxStoredBytes ?? DEFAULT_MAX_WORKSPACE_STORED_BYTES;
    if (
      limits.maxManifestBytes !== undefined &&
      (!Number.isSafeInteger(limits.maxManifestBytes) ||
        limits.maxManifestBytes <= 0 ||
        limits.maxManifestBytes > MAX_WORKSPACE_MANIFEST_BYTES)
    ) {
      throw new Error(
        `Invalid maxManifestBytes limit: must be a positive integer <= ${MAX_WORKSPACE_MANIFEST_BYTES}`,
      );
    }
    this.maxManifestBytes = limits.maxManifestBytes ?? MAX_WORKSPACE_MANIFEST_BYTES;
    this.accessModeValue = limits.accessMode ?? 'read-write';
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  getBlobCacheStats(): { entryCount: number; totalBytes: number; maxBytes: number } {
    return {
      entryCount: this.blobCache.size,
      totalBytes: this.blobCacheBytes,
      maxBytes: this.maxBlobCacheBytes,
    };
  }

  get accessMode(): ProjectRepositoryAccessMode {
    return this.accessModeValue;
  }

  get isReadOnly(): boolean {
    return this.accessModeValue === 'read-only';
  }

  /** Internal authority binding target; this path does not itself grant write access. */
  writerAuthorityDataRoot(): string { return this.dataRoot; }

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
    if (unbound && !existsSync(path.join(this.dataRoot, 'workspace-v1.json'))) {
      throw new Error('PROJECT_WRITER_AUTHORITY_REQUIRED');
    }
    this.initializing = true;
    this.initializationPromise = this.initializeWorkspace(this.isReadOnly || unbound).finally(() => {
      this.initializing = false;
    });
    return this.initializationPromise;
  }

  private async initializeWorkspace(readOnly = false): Promise<void> {
    if (this.initialized) return;
    this.derivedArchetypeCache.clear();
    const blobsDir = path.join(this.dataRoot, 'source-bytes');
    const manifestPath = path.join(this.dataRoot, 'workspace-v1.json');
    let manifestExists = false;
    if (readOnly) {
      await this.requireExistingPrivateDirectory(this.dataRoot, 'project persistence root');
      await this.requireExistingPrivateDirectory(blobsDir, 'project source storage directory');
    } else {
      this.assertWritable();
      await mkdir(this.dataRoot, { recursive: true, mode: 0o700 });
      const rootStat = await lstat(this.dataRoot);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Unsafe project persistence root');
      if ((rootStat.mode & 0o077) !== 0) await chmod(this.dataRoot, 0o700);
      await mkdir(blobsDir, { recursive: true, mode: 0o700 });
      const blobStat = await lstat(blobsDir);
      if (!blobStat.isDirectory() || blobStat.isSymbolicLink()) throw new Error('Unsafe project source storage directory');
      if ((blobStat.mode & 0o077) !== 0) await chmod(blobsDir, 0o700);
    }
    try {
      const manifestStat = await lstat(manifestPath);
      manifestExists = true;
      if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || manifestStat.nlink !== 1 || (manifestStat.mode & 0o077) !== 0) {
        throw new Error('Unsafe persisted project manifest');
      }
      if (manifestStat.size > this.maxManifestBytes) throw new Error('Persisted project manifest exceeds the supported size limit');
      const manifestHandle = await open(manifestPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      let manifestBytes: string;
      try { manifestBytes = await manifestHandle.readFile('utf8'); } finally { await manifestHandle.close(); }
      const raw = JSON.parse(manifestBytes) as Partial<PersistedWorkspace>;
      if (raw.schemaVersion !== 1 || !Array.isArray(raw.projects) || !Array.isArray(raw.files) ||
          !Array.isArray(raw.idmlReports) || !Array.isArray(raw.articles) || !Array.isArray(raw.issuePlans) || !Array.isArray(raw.designProfiles)) {
        throw new Error('Invalid project workspace manifest');
      }
      const parsed: PersistedWorkspace = {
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
      const filesById = new Map<string, UploadedFileRecord>();
      if (projectIds.size !== parsed.projects.length) throw new Error('Persisted project manifest contains duplicate project IDs');
      for (const project of parsed.projects) this.projects.set(project.projectId, project);
      const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      for (const file of parsed.files) {
        if (!SOURCE_FILE_ID.test(file.fileId) || !projectIds.has(file.projectId) || filesById.has(file.fileId)) {
          throw new Error('Persisted source file identity or project reference is invalid');
        }
        filesById.set(file.fileId, file);
        this.files.set(file.fileId, file);
        if (file.status === 'rejected' || file.status === 'unsupported') {
          continue;
        }
        const blobPath = path.join(blobsDir, `${file.fileId}.blob`);
        await this.verifyBlobOnDisk(blobPath, file, chunk);
        this.activeFileIds.add(file.fileId);
        this.activeBlobBytes += file.sizeBytes;
      }
      for (const [id, value] of parsed.idmlReports) {
        const source = filesById.get(id);
        if (id !== value.fileId || source?.kind !== 'idml' || source.sha256 !== value.sha256) throw new Error('Persisted IDML report reference is invalid');
        this.idmlReports.set(id, value);
      }
      for (const [id, value] of parsed.articles) {
        const source = filesById.get(value.sourceFileId);
        if (id !== value.articleId || source?.kind !== 'docx' || source.sha256 !== value.sourceSha256) throw new Error('Persisted DOCX article reference is invalid');
        this.articles.set(id, value);
      }
      for (const [id, value] of parsed.issuePlans) {
        if (id !== value.planId || !projectIds.has(value.projectId)) throw new Error('Persisted issue plan reference is invalid');
        for (const item of value.articles) {
          const article = this.articles.get(item.articleId);
          if (!article || filesById.get(article.sourceFileId)?.projectId !== value.projectId) throw new Error('Persisted issue plan contains a foreign or missing article');
          if (item.targetIssueFileId && filesById.get(item.targetIssueFileId)?.projectId !== value.projectId) throw new Error('Persisted issue plan contains a foreign layout target');
        }
        this.issuePlans.set(id, value);
      }
      for (const [id, value] of parsed.designProfiles) {
        if (!projectIds.has(id) || value.profileId.length === 0) throw new Error('Persisted design profile reference is invalid');
        this.designProfiles.set(id, value);
      }
      for (const [id, value] of parsed.issueCompositions) {
        if (id !== value.compositionId || !projectIds.has(value.projectId)) throw new Error('Persisted composition reference is invalid');
        this.issueCompositions.set(id, value);
      }
      this.issuePlanTransitions = [];
      for (const transition of parsed.issuePlanTransitions ?? []) {
        if (!projectIds.has(transition.projectId) || !this.issuePlans.has(transition.planId)) {
          throw new Error('Persisted issue plan transition reference is invalid');
        }
        this.issuePlanTransitions.push(transition);
      }
      const seenDesignDnaProjectIds = new Set<string>();
      for (const [id, value] of parsed.designDnaStates ?? []) {
        if (seenDesignDnaProjectIds.has(id)) {
          throw new Error(`Persisted Design DNA state contains duplicate project key: ${id}`);
        }
        const ownerProject = this.projects.get(id);
        if (!ownerProject) {
          throw new Error('Persisted Design DNA state project reference is invalid');
        }
        seenDesignDnaProjectIds.add(id);
        const ownedIdmlReports = Array.from(this.idmlReports.values()).filter(
          (report) => filesById.get(report.fileId)?.projectId === id
        );
        validatePersistedProjectDesignDnaState({
          projectId: ownerProject.projectId,
          publicationName: ownerProject.publicationTitle,
          isSampleData: ownerProject.isSampleData,
          ownedIdmlReports,
          state: value,
        });
        this.designDnaStates.set(id, value);
      }
      this.reconcileSourceStorageDirectory();
      this.initialized = true;
      this.rememberCommittedWorkspace(parsed);
      return;
    } catch (error) {
      if (readOnly) {
        this.resetUninitializedState();
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !manifestExists) {
          throw new WorkspaceNotInitializedError('WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (workspace-v1.json manifest is missing); start the application once before launching MCP.');
        }
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || manifestExists) {
        this.resetUninitializedState();
        throw error;
      }
    }

    if (readOnly) {
      this.resetUninitializedState();
      throw new WorkspaceNotInitializedError('WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (workspace-v1.json manifest is missing); start the application once before launching MCP.');
    }

    this.reconcileSourceStorageDirectory();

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
    this.projects.set(demoProjectId, demoProject);
    this.designProfiles.set(demoProjectId, getSampleDesignProfile());

    // 1. Seed real parsed synthetic IDML #1 (two-stories-with-orphan)
    const idmlBuf1 = await buildSyntheticIdmlBuffer('two-stories-with-orphan');
    await this.ingestBufferInternal(demoProjectId, 'sayi48_forma02_yetim_oykulu.idml', idmlBuf1, true);

    // 2. Seed real parsed synthetic IDML #2 (threaded-story)
    const idmlBuf2 = await buildSyntheticIdmlBuffer('threaded-story');
    await this.ingestBufferInternal(demoProjectId, 'sayi47_forma03_zincirli_akis.idml', idmlBuf2, true);

    // 3. Seed real parsed synthetic DOCX #1 (simple-article)
    const docxBuf1 = await buildSyntheticDocxBuffer('simple-article');
    const resDocx1 = await this.ingestBufferInternal(
      demoProjectId,
       'makale01_anadolu_brutalizm.docx',
      docxBuf1,
      true
    );

    // 4. Seed real parsed synthetic DOCX #2 (complex-article)
    const docxBuf2 = await buildSyntheticDocxBuffer('complex-article');
    const resDocx2 = await this.ingestBufferInternal(
      demoProjectId,
      'makale02_kursun_hurufat_soylesi.docx',
      docxBuf2,
      true
    );

    // 5. Seed real sample source proof PDF
    const pdfBuf = buildSampleSourceProofPdfBuffer();
    await this.ingestBufferInternal(demoProjectId, 'sayi48_s24_25_kaynak_prova.pdf', pdfBuf, true);

    // 6. Seed initial sample Issue Plan
    const archetypes = getSampleArchetypes();
    const art1 = resDocx1.article!;
    const art2 = resDocx2.article!;
    const idmlFile1 = Array.from(this.files.values()).find(
      (f) => f.projectId === demoProjectId && f.originalName.includes('yetim_oykulu')
    );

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
          targetIssueFileId: idmlFile1?.fileId ?? null,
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
          targetIssueFileId: idmlFile1?.fileId ?? null,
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

    this.issuePlans.set(demoPlan.planId, demoPlan);
    this.initialized = true;
    await this.serializeWrite(() => this.persist());
  }

  private async requireExistingPrivateDirectory(directory: string, label: string): Promise<void> {
    let metadata;
    try {
      metadata = await lstat(directory);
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
    this.projects.clear();
    this.files.clear();
    this.blobCache.clear();
    this.blobCacheBytes = 0;
    this.idmlReports.clear();
    this.articles.clear();
    this.issuePlans.clear();
    this.designProfiles.clear();
    this.issueCompositions.clear();
    this.issuePlanTransitions = [];
    this.designDnaStates.clear();
    this.derivedArchetypeCache.clear();
    this.committedWorkspace = null;
    this.activeFileIds.clear();
    this.committedActiveFileIds.clear();
    this.activeBlobBytes = 0;
    this.committedActiveBlobBytes = 0;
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

  listProjects(): ProjectRecord[] {
    return Array.from(this.projects.values());
  }

  hasProject(projectId: string): boolean {
    return this.projects.has(projectId);
  }

  getProject(projectId: string): ProjectRecord | undefined {
    return this.projects.get(projectId);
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

  getProjectArchetypes(projectId: string): LayoutArchetype[] {
    const designProfile = this.designProfiles.get(projectId);
    if (!designProfile) return [];
    if (this.designDnaStates.has(projectId)) {
      return designProfile.archetypes;
    }
    const derived: LayoutArchetype[] = [];
    for (const file of this.files.values()) {
      if (file.projectId !== projectId) continue;
      const report = this.idmlReports.get(file.fileId);
      if (report) {
        derived.push(...this.getDerivedArchetypesForReport(report));
      }
    }
    return [...designProfile.archetypes, ...derived];
  }

  getProjectOverview(projectId: string): {
    project: ProjectRecord;
    files: UploadedFileRecord[];
    issuePlans: VersionedIssuePlan[];
    counts: { idmlReports: number; articles: number; compositions: number };
  } | null {
    const project = this.projects.get(projectId);
    if (!project) return null;
    const files: UploadedFileRecord[] = [];
    const fileIds = new Set<string>();
    let idmlReports = 0;
    for (const file of this.files.values()) {
      if (file.projectId !== projectId) continue;
      files.push(file);
      fileIds.add(file.fileId);
      if (this.idmlReports.has(file.fileId)) idmlReports++;
    }
    let articles = 0;
    for (const article of this.articles.values()) {
      if (fileIds.has(article.sourceFileId)) articles++;
    }
    const issuePlans = Array.from(this.issuePlans.values()).filter((p) => p.projectId === projectId);
    let compositions = 0;
    for (const record of this.issueCompositions.values()) {
      if (record.projectId === projectId) compositions++;
    }
    return {
      project,
      files,
      issuePlans,
      counts: { idmlReports, articles, compositions },
    };
  }

  /** Read only the metadata needed by scoped query clients from an initialized owner. */
  getProjectMetadataSummary(projectId: string) {
    if (!this.initialized) return null;
    const project = this.projects.get(projectId);
    if (!project) return null;
    let fileCount = 0;
    let issuePlanCount = 0;
    for (const file of this.files.values()) if (file.projectId === projectId) fileCount++;
    for (const plan of this.issuePlans.values()) if (plan.projectId === projectId) issuePlanCount++;
    return {
      projectId: project.projectId, name: project.name, publicationTitle: project.publicationTitle,
      createdAt: project.createdAt, isSampleData: project.isSampleData, fileCount, issuePlanCount,
    };
  }

  async createProject(input: {
    name: string;
    publicationTitle: string;
    issnOrCode?: string;
  }): Promise<ProjectRecord> {
    this.assertWritable();
    return this.serializeWrite(async () => {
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
      this.projects.set(projectId, record);

      // Initialize genuinely empty design profile for clean user projects (zero sample-data contamination)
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
      this.designProfiles.set(projectId, emptyCleanProfile);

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
      this.issuePlans.set(initialPlan.planId, initialPlan);

      await this.persist();

      return record;
    });
  }

  getWorkspaceSnapshot(projectId: string): ProjectWorkspaceSnapshot | null {
    const project = this.projects.get(projectId);
    if (!project) return null;

    const files = Array.from(this.files.values()).filter((f) => f.projectId === projectId);
    const idmlReports: Record<string, IdmlInspectionReport> = {};
    for (const f of files) {
      const rep = this.idmlReports.get(f.fileId);
      if (rep) idmlReports[f.fileId] = rep;
    }

    const fileIds = new Set(files.map((f) => f.fileId));
    const articles = Array.from(this.articles.values()).filter((a) =>
      fileIds.has(a.sourceFileId)
    );
    const issuePlans = Array.from(this.issuePlans.values()).filter(
      (p) => p.projectId === projectId
    );
    const issueCompositions = this.listIssueCompositions(projectId);
    const designProfile = this.designProfiles.get(projectId);
    if (!designProfile) {
      throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
    }

    const persistedDesignDna = this.designDnaStates.get(projectId);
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
      activeFileCount: this.activeFileIds.size,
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
   * Non-destructively reconciles `source-bytes/` regular `.blob` file lengths against the
   * repository's manifest and active in-memory buffers without modifying historical files.
   */
  reconcileSourceStorageAccounting(): SourceStorageAccountingSnapshot {
    if (!this.initialized) {
      return this.getSourceStorageAccounting();
    }
    this.reconcileSourceStorageDirectory();
    return this.getSourceStorageAccounting();
  }

  async ingestBuffer(
    projectId: string,
    originalName: string,
    buffer: Buffer,
    isSampleData: boolean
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
    isSampleData: boolean
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
    this.assertWritable();
    if (!this.projects.has(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }

    const sanitizedName = sanitizeFilename(originalName);
    const lower = sanitizedName.toLowerCase();
    if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
      throw new Error(
        `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`
      );
    }
    this.validateHeaderMagic(lower, buffer);

    const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
    const uploadedAt = new Date().toISOString();
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const sizeBytes = buffer.byteLength;

    return this.finalizeIngestedSource({
      projectId,
      fileId,
      originalName,
      sanitizedName,
      lower,
      sha256,
      sizeBytes,
      uploadedAt,
      isSampleData,
      loadParserBuffer: async () => buffer,
      writeAcceptedBlob: () => this.persistAcceptedBlobFromBuffer(fileId, buffer),
    });
  }

  private validateHeaderMagic(lower: string, header: Buffer): void {
    if (lower.endsWith('.pdf') && (header.length < 5 || header.subarray(0, 5).toString('ascii') !== '%PDF-')) {
      throw new Error('GECERSIZ_PDF_BASLIGI: Dosya uzantısı .pdf olmasına rağmen %PDF- imzası taşımıyor.');
    }
    if (lower.endsWith('.png') && (header.length < PNG_MAGIC.length || !header.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC))) {
      throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .png olmasına rağmen geçerli PNG imzası taşımıyor.');
    }
    if ((lower.endsWith('.jpg') || lower.endsWith('.jpeg')) && (header.length < JPEG_MAGIC.length || !header.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC))) {
      throw new Error('GECERSIZ_GORSEL_BASLIGI: Dosya uzantısı .jpg/.jpeg olmasına rağmen geçerli JPEG imzası taşımıyor.');
    }
  }

  private async readPrivateUploadFileBuffer(sourceFilePath: string): Promise<Buffer> {
    const handle = await open(sourceFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
        throw new Error('Unsafe temporary upload source file');
      }
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  private async hashPrivateUploadFile(sourceFilePath: string): Promise<{ sha256: string; sizeBytes: number }> {
    const handle = await open(sourceFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
        throw new Error('Unsafe temporary upload source file');
      }
      const hash = crypto.createHash('sha256');
      const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let sizeBytes = 0;
      while (true) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        hash.update(chunk.subarray(0, bytesRead));
        sizeBytes += bytesRead;
      }
      return { sha256: hash.digest('hex'), sizeBytes };
    } finally {
      await handle.close();
    }
  }

  async ingestFile(
    projectId: string,
    originalName: string,
    sourceFilePath: string,
    isSampleData: boolean
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
    const ingest = async () => {
      this.assertWritable();
      if (!this.initialized && !this.initializing) await this.ensureInitialized();
      return this.ingestFileInternal(projectId, originalName, sourceFilePath, isSampleData);
    };
    if (this.isReadOnly) return ingest();
    return withProjectWriterOperation(this, ingest);
  }

  private async ingestFileInternal(
    projectId: string,
    originalName: string,
    sourceFilePath: string,
    isSampleData: boolean
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
    this.assertWritable();
    if (!this.projects.has(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }

    const sanitizedName = sanitizeFilename(originalName);
    const lower = sanitizedName.toLowerCase();
    if (!/\.(idml|zip|docx|pdf|png|jpe?g|indt|indd)$/.test(lower)) {
      throw new Error(
        `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg, .indd.`
      );
    }

    let sizeBytes = 0;
    const probeHandle = await open(sourceFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const st = await probeHandle.stat();
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
        throw new Error('Unsafe temporary upload source file');
      }
      sizeBytes = st.size;
      if (lower.endsWith('.pdf') || lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
        const header = Buffer.alloc(8);
        const { bytesRead } = await probeHandle.read(header, 0, header.length, 0);
        this.validateHeaderMagic(lower, header.subarray(0, bytesRead));
      }
    } finally {
      await probeHandle.close();
    }

    const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
    const uploadedAt = new Date().toISOString();

    if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
      const hashed = await this.hashPrivateUploadFile(sourceFilePath);
      return this.finalizeIngestedSource({
        projectId,
        fileId,
        originalName,
        sanitizedName,
        lower,
        sha256: hashed.sha256,
        sizeBytes: hashed.sizeBytes,
        uploadedAt,
        isSampleData,
        loadParserBuffer: async () => Buffer.alloc(0),
        writeAcceptedBlob: async () => {
          throw new Error('Unsupported binary files must not persist source blobs');
        },
      });
    }

    if (lower.endsWith('.idml') || lower.endsWith('.zip') || lower.endsWith('.docx')) {
      const buffer = await this.readPrivateUploadFileBuffer(sourceFilePath);
      const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
      return this.finalizeIngestedSource({
        projectId,
        fileId,
        originalName,
        sanitizedName,
        lower,
        sha256,
        sizeBytes: buffer.byteLength,
        uploadedAt,
        isSampleData,
        loadParserBuffer: async () => buffer,
        writeAcceptedBlob: () => this.persistAcceptedBlobFromBuffer(fileId, buffer),
      });
    }

    return this.finalizeIngestedSource({
      projectId,
      fileId,
      originalName,
      sanitizedName,
      lower,
      sha256: '',
      sizeBytes,
      uploadedAt,
      isSampleData,
      loadParserBuffer: async () => this.readPrivateUploadFileBuffer(sourceFilePath),
      writeAcceptedBlob: () => this.persistAcceptedBlobFromFile(fileId, sourceFilePath, sizeBytes),
    });
  }

  private async finalizeIngestedSource(input: {
    projectId: string;
    fileId: string;
    originalName: string;
    sanitizedName: string;
    lower: string;
    sha256: string;
    sizeBytes: number;
    uploadedAt: string;
    isSampleData: boolean;
    loadParserBuffer: () => Promise<Buffer>;
    writeAcceptedBlob: () => Promise<{ blobPath: string; byteLength: number; sha256: string }>;
  }): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
    const { projectId, fileId, originalName, sanitizedName, lower, sha256, sizeBytes, uploadedAt, isSampleData } = input;
    const commitMetadata = async (mutate: () => void): Promise<void> => {
      if (!this.initialized) {
        mutate();
        return;
      }
      await this.serializeWrite(async () => {
        mutate();
        await this.persist();
      });
    };

    const commitAcceptedWithBlob = async <T>(
      onBlobWritten: (written: { sha256: string; byteLength: number }) => T,
    ): Promise<T> => {
      const run = async (): Promise<T> => {
        const written = await input.writeAcceptedBlob();
        const result = onBlobWritten(written);
        if (this.initialized) {
          await this.persistWithBlobCleanup(written.blobPath, written.byteLength);
        }
        return result;
      };
      if (!this.initialized) {
        return run();
      }
      return this.serializeWrite(run);
    };

    // Reject native binary .indd / .indt with honest message (Rule 6) without storing unused binary blobs.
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
      await commitMetadata(() => {
        this.files.set(fileId, record);
      });
      return { file: record };
    }

    if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
      let report: IdmlInspectionReport;
      try {
        const buffer = await input.loadParserBuffer();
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
        await commitMetadata(() => {
          this.files.set(fileId, record);
        });
        throw err;
      }

      const record = await commitAcceptedWithBlob((written) => {
        const nextRecord: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'idml',
          mimeType: 'application/vnd.adobe.indesign-idml-package',
          sizeBytes: written.byteLength,
          sha256: written.sha256,
          uploadedAt,
          status: report.status,
          proofKind: 'approximate-structural-idml',
          statusMessage:
            report.findings.length > 0
              ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
              : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
          isSampleData,
        };
        this.files.set(fileId, nextRecord);
        this.idmlReports.set(fileId, report);
        return nextRecord;
      });
      const ownerProject = this.projects.get(projectId);
      let designDnaExtraction: AutoDesignDnaExtractionStatus = { status: 'skipped' };
      if (
        !isSampleData &&
        ownerProject &&
        !ownerProject.isSampleData &&
        report.spreads.some((spread) => spread.spreadType === 'document-spread')
      ) {
        try {
          const extracted = await this.extractDesignDna(projectId);
          designDnaExtraction = {
            status: 'completed',
            stateVersion: extracted.designDna.stateVersion,
          };
        } catch (extractionError) {
          designDnaExtraction = {
            status: 'failed',
            retryable: !this.persistenceUncertain,
            error: (extractionError as Error).message,
          };
        }
      }
      return { file: record, idmlReport: report, designDnaExtraction };
    }

    if (lower.endsWith('.docx')) {
      const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
      let article: StructuredArticle;
      try {
        const buffer = await input.loadParserBuffer();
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
        await commitMetadata(() => {
          this.files.set(fileId, record);
        });
        throw err;
      }

      const record = await commitAcceptedWithBlob((written) => {
        const nextRecord: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'docx',
          mimeType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: written.byteLength,
          sha256: written.sha256,
          uploadedAt,
          status:
            article.lossAccounting.unsupportedBlocks > 0
              ? 'partially-parsed'
              : 'parsed',
          proofKind: 'none',
          statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
          isSampleData,
        };
        this.files.set(fileId, nextRecord);
        this.articles.set(articleId, article);
        return nextRecord;
      });
      return { file: record, article };
    }

    if (lower.endsWith('.pdf')) {
      const record = await commitAcceptedWithBlob((written) => {
        const nextRecord: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'pdf',
          mimeType: 'application/pdf',
          sizeBytes: written.byteLength,
          sha256: written.sha256,
          uploadedAt,
          status: 'parsed',
          proofKind: 'source-proof-pdf',
          statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
          isSampleData,
        };
        this.files.set(fileId, nextRecord);
        return nextRecord;
      });
      return { file: record };
    }

    if (lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')) {
      const mimeType = lower.endsWith('.png') ? 'image/png' : 'image/jpeg';
      const record = await commitAcceptedWithBlob((written) => {
        const nextRecord: UploadedFileRecord = {
          fileId,
          projectId,
          originalName,
          sanitizedName,
          kind: 'image',
          mimeType,
          sizeBytes: written.byteLength,
          sha256: written.sha256,
          uploadedAt,
          status: 'parsed',
          proofKind: 'none',
          statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
          isSampleData,
        };
        this.files.set(fileId, nextRecord);
        return nextRecord;
      });
      return { file: record };
    }

    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`
    );
  }

  getFile(fileId: string): UploadedFileRecord | undefined {
    return this.files.get(fileId);
  }

  getFileBuffer(fileId: string): Buffer | undefined {
    const file = this.files.get(fileId);
    if (!file || !SOURCE_FILE_ID.test(fileId) || !this.activeFileIds.has(fileId)) return undefined;
    const cached = this.getCachedBlob(fileId);
    if (cached) return cached;
    const bytes = this.readVerifiedBlobSync(fileId, file.sizeBytes, file.sha256);
    this.setCachedBlob(fileId, bytes);
    return bytes;
  }

  async readFileBuffer(fileId: string): Promise<Buffer | undefined> {
    const file = this.files.get(fileId);
    if (!file || !SOURCE_FILE_ID.test(fileId) || !this.activeFileIds.has(fileId)) return undefined;
    const cached = this.getCachedBlob(fileId);
    if (cached) return Buffer.from(cached);
    const bytes = await this.readVerifiedBlobAsync(fileId, file.sizeBytes, file.sha256);
    if (this.setCachedBlob(fileId, bytes)) {
      return Buffer.from(bytes);
    }
    return bytes;
  }

  getIdmlReport(fileId: string): IdmlInspectionReport | undefined {
    return this.idmlReports.get(fileId);
  }

  getArticleByFileId(fileId: string): StructuredArticle | undefined {
    return Array.from(this.articles.values()).find((a) => a.sourceFileId === fileId);
  }

  getArticle(articleId: string): StructuredArticle | undefined {
    return this.articles.get(articleId);
  }

  getIssuePlan(planId: string): VersionedIssuePlan | undefined {
    return this.issuePlans.get(planId);
  }

  getIssueComposition(compositionId: string): IssueCompositionRecord | undefined {
    return this.issueCompositions.get(compositionId);
  }

  listIssueCompositions(projectId: string): IssueCompositionRecord[] {
    return [...this.issueCompositions.values()].filter((record) => record.projectId === projectId);
  }

  findCompositionByRequestDigest(projectId: string, requestDigest: string): IssueCompositionRecord | undefined {
    return [...this.issueCompositions.values()].find((record) => record.projectId === projectId && record.requestDigest === requestDigest);
  }

  findCompositionByJobId(jobId: string): IssueCompositionRecord | undefined {
    return [...this.issueCompositions.values()].find((record) => record.jobId === jobId);
  }

  async saveIssueComposition(record: IssueCompositionRecord): Promise<void> {
    this.assertWritable();
    return this.serializeWrite(async () => {
      const parsed = IssueCompositionRecordSchema.parse(record);
      const project = this.projects.get(parsed.projectId);
      if (!project || project.isSampleData) throw new Error('COMPOSITION_PROJECT_NOT_WRITABLE');
      const v2 = IssueCompositionRecordV2Schema.safeParse(parsed);
      if (v2.success) {
        const value = v2.data;
        const sourceLayout = this.files.get(value.idmlSourceFileId);
        const plan = this.issuePlans.get(value.planId);
        if (sourceLayout?.projectId !== value.projectId || sourceLayout.kind !== 'idml' || sourceLayout.sha256 !== value.idmlSourceSha256 ||
            plan?.projectId !== value.projectId || plan.version !== value.planVersion) throw new Error('COMPOSITION_SOURCE_OR_PLAN_IDENTITY_MISMATCH');
        for (const item of value.articles) {
          const sourceArticle = this.articles.get(item.articleId);
          const sourceDocx = this.files.get(item.docxFileId);
          if (!sourceArticle || sourceArticle.sourceSha256 !== item.docxSha256 || sourceArticle.sourceFileId !== item.docxFileId ||
              sourceDocx?.projectId !== value.projectId || sourceDocx.kind !== 'docx' || sourceDocx.sha256 !== item.docxSha256) {
            throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
          }
        }
      } else {
        const legacy = LegacyIssueCompositionRecordSchema.parse(parsed);
        const sourceLayout = this.files.get(legacy.sourceIdmlFileId);
        const sourceArticle = this.articles.get(legacy.articleId);
        const sourceDocx = this.files.get(legacy.sourceDocxFileId);
        if (sourceLayout?.projectId !== legacy.projectId || sourceLayout.sha256 !== legacy.sourceIdmlSha256 ||
            sourceArticle?.sourceSha256 !== legacy.sourceDocxSha256 || sourceArticle.sourceFileId !== legacy.sourceDocxFileId ||
            sourceDocx?.projectId !== legacy.projectId || sourceDocx.sha256 !== legacy.sourceDocxSha256) throw new Error('COMPOSITION_SOURCE_IDENTITY_MISMATCH');
      }
      const existing = this.issueCompositions.get(parsed.compositionId);
      const byJob = [...this.issueCompositions.values()].find((entry) => entry.jobId === parsed.jobId);
      const byDigest = [...this.issueCompositions.values()].find((entry) => entry.projectId === parsed.projectId && entry.requestDigest === parsed.requestDigest);
      if ((existing && (existing.requestDigest !== parsed.requestDigest || existing.jobId !== parsed.jobId)) ||
          (byJob && byJob.compositionId !== parsed.compositionId) ||
          (byDigest && (byDigest.jobId !== parsed.jobId || byDigest.compositionId !== parsed.compositionId))) {
        throw new Error('COMPOSITION_IDEMPOTENCY_RECORD_CONFLICT');
      }
      const existingV2 = existing ? IssueCompositionRecordV2Schema.safeParse(existing) : undefined;
      if (existing && existingV2?.success && v2.success) {
        if (!sameCompositionIdentity(existingV2.data, v2.data) || !canAdvanceComposition(existingV2.data.lifecycleStatus, v2.data.lifecycleStatus)) {
          throw new Error('COMPOSITION_LIFECYCLE_TRANSITION_INVALID');
        }
        if ((existingV2.data.producerBinding && JSON.stringify(existingV2.data.producerBinding) !== JSON.stringify(v2.data.producerBinding)) ||
            (existingV2.data.refusalCode && existingV2.data.refusalCode !== v2.data.refusalCode)) {
          throw new Error('COMPOSITION_PRODUCER_OR_REFUSAL_BINDING_IMMUTABLE');
        }
        if ((existingV2.data.derivativeArtifactId && existingV2.data.derivativeArtifactId !== v2.data.derivativeArtifactId) ||
            (existingV2.data.qcArtifactId && existingV2.data.qcArtifactId !== v2.data.qcArtifactId) ||
            (existingV2.data.derivativeSha256 && existingV2.data.derivativeSha256 !== v2.data.derivativeSha256)) {
          throw new Error('COMPOSITION_ARTIFACT_IDENTITY_CHANGED');
        }
      } else if (existing && !v2.success) {
        if (JSON.stringify(existing) !== JSON.stringify(parsed)) throw new Error('LEGACY_COMPOSITION_RECORD_IMMUTABLE');
        return;
      }
      this.issueCompositions.set(parsed.compositionId, parsed);
      await this.persist();
    });
  }

  listIssuePlanTransitions(planId: string): IssuePlanTransitionAuditRecord[] {
    return this.issuePlanTransitions.filter((record) => record.planId === planId);
  }

  async saveIssuePlan(plan: VersionedIssuePlan, transitionRecord?: IssuePlanTransitionAuditRecord): Promise<void> {
    this.assertWritable();
    return this.serializeWrite(async () => {
      // Validate the persisted contract before mutating repository state. In particular,
      // section identity and membership must survive both the in-memory and manifest paths.
      const parsed = VersionedIssuePlanSchema.parse(plan);
      const existing = this.issuePlans.get(parsed.planId);
      if (existing && existing.projectId !== parsed.projectId) throw new Error('SAYI_PLANI_PROJE_KIMLIGI_DEGISIMI_REDDEDILDI');
      if (existing && parsed.version !== existing.version + 1) throw new Error('SAYI_PLANI_SURUM_ARTISI_GECERSIZ');
      if (!existing && parsed.version !== 1) throw new Error('SAYI_PLANI_ILK_SURUMU_GECERSIZ');
      const sectionIds = new Set((parsed.sectionConstraints ?? []).map((section) => section.sectionId));
      for (const item of parsed.articles) {
        if (item.sectionId !== undefined && !sectionIds.has(item.sectionId)) {
          throw new Error(`SAYI_PLANI_BOLUM_KIMLIGI_BULUNAMADI:${item.sectionId}`);
        }
      }
      const parsedTransition = transitionRecord
        ? IssuePlanTransitionAuditRecordSchema.parse(transitionRecord)
        : undefined;
      if (parsedTransition && (parsedTransition.planId !== parsed.planId || parsedTransition.projectId !== parsed.projectId || parsedTransition.nextVersion !== parsed.version)) {
        throw new Error('SAYI_PLANI_GECIS_KAYDI_KIMLIK_UYUSMAZLIGI');
      }
      this.issuePlans.set(parsed.planId, parsed);
      if (parsedTransition) {
        this.issuePlanTransitions.push(parsedTransition);
      }
      await this.persist();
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
    if (!this.projects.has(projectId)) return null;
    const state = this.designDnaStates.get(projectId);
    if (!state) return null;
    return buildProjectDesignDnaSummary(state, eraId);
  }

  /** Strictly read-only: builds and validates a DesignDnaConstraintBundle without mutating state. */
  buildProjectDesignDnaBundle(projectId: string, eraId?: string): DesignDnaConstraintBundle | null {
    const project = this.projects.get(projectId);
    if (!project || project.isSampleData) return null;
    const state = this.designDnaStates.get(projectId);
    if (!state) return null;
    return buildProjectDesignDnaConstraintBundle({
      projectId,
      publicationName: project.publicationTitle,
      state,
      eraId,
    });
  }

  async extractDesignDna(
    projectId: string,
    options?: { eraId?: string; eraLabel?: string }
  ): Promise<{ designProfile: DesignProfile; designDna: ProjectDesignDnaSummary }> {
    return this.serializeWrite(async () => {
      const project = this.projects.get(projectId);
      if (!project) {
        throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
      }
      if (project.isSampleData) {
        throw new Error(
          'ORNEK_PROJE_SALT_OKUNUR: Örnek proje üzerinde Tasarım DNA çıkarımı çalıştırılamaz.'
        );
      }
      const existingProfile = this.designProfiles.get(projectId);
      if (!existingProfile) {
        throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}"`);
      }
      const projectFileIds = new Set(
        Array.from(this.files.values())
          .filter((file) => file.projectId === projectId && file.kind === 'idml')
          .map((file) => file.fileId)
      );
      const reports = Array.from(this.idmlReports.values()).filter((report) =>
        projectFileIds.has(report.fileId)
      );

      const { state, designProfile } = extractProjectDesignDna({
        projectId,
        publicationName: project.publicationTitle,
        reports,
        existingProfile,
        existingState: this.designDnaStates.get(projectId),
        eraId: options?.eraId,
        eraLabel: options?.eraLabel,
      });

      this.designDnaStates.set(projectId, state);
      this.designProfiles.set(projectId, designProfile);
      await this.persist();

      return {
        designProfile,
        designDna: buildProjectDesignDnaSummary(state),
      };
    });
  }

  async reviewDesignDnaRule(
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
    return this.serializeWrite(async () => {
      const project = this.projects.get(projectId);
      if (!project) {
        throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
      }
      if (project.isSampleData) {
        throw new Error('ORNEK_PROJE_SALT_OKUNUR: Örnek proje kuralları değiştirilemez.');
      }
      const state = this.designDnaStates.get(projectId);
      const existingProfile = this.designProfiles.get(projectId);
      if (!state || !existingProfile) {
        throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
      }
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

      this.designDnaStates.set(projectId, nextState);
      this.designProfiles.set(projectId, nextProfile);
      await this.persist();

      return {
        rule: updatedRule,
        designProfile: nextProfile,
        designDna: buildProjectDesignDnaSummary(nextState, input.expectedEraId ?? nextState.activeEraId),
      };
    });
  }

  async reviewDesignDnaArchetype(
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
    return this.serializeWrite(async () => {
      const project = this.projects.get(projectId);
      if (!project) {
        throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
      }
      if (project.isSampleData) {
        throw new Error('ORNEK_PROJE_SALT_OKUNUR: Örnek proje arketipleri değiştirilemez.');
      }
      const state = this.designDnaStates.get(projectId);
      const existingProfile = this.designProfiles.get(projectId);
      if (!state || !existingProfile) {
        throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
      }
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

      this.designDnaStates.set(projectId, nextState);
      this.designProfiles.set(projectId, nextProfile);
      await this.persist();

      return {
        archetype: updatedArchetype,
        designProfile: nextProfile,
        designDna: buildProjectDesignDnaSummary(nextState, input.expectedEraId ?? nextState.activeEraId),
      };
    });
  }

  async recordDesignDnaOverride(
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
  ): Promise<{
    trace: EditorialOverrideTrace;
    chainVerification: { valid: true; count: number } | { valid: false; error: string };
    designDna: ProjectDesignDnaSummary;
  }> {
    return this.serializeWrite(async () => {
      const project = this.projects.get(projectId);
      if (!project) {
        throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
      }
      if (project.isSampleData) {
        throw new Error('ORNEK_PROJE_SALT_OKUNUR: Örnek proje üzerinde editoryal değişiklik kaydedilemez.');
      }
      const state = this.designDnaStates.get(projectId);
      if (!state) {
        throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
      }
      assertDesignDnaStateVersion(state, input.expectedStateVersion);

      let article: StructuredArticle | undefined;
      if (input.articleId) {
        const candidate = this.articles.get(input.articleId);
        const sourceFile = candidate ? this.files.get(candidate.sourceFileId) : undefined;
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

      this.designDnaStates.set(projectId, nextState);
      await this.persist();

      return {
        trace,
        chainVerification,
        designDna: buildProjectDesignDnaSummary(nextState, input.targetDesignEraId),
      };
    });
  }

  private async serializeWrite<T>(operation: () => Promise<T>): Promise<T> {
    const run = async () => {
      let release!: () => void;
      const next = new Promise<void>((resolve) => { release = resolve; });
      const prior = this.writeQueue;
      this.writeQueue = prior.then(() => next);
      await prior;
      try {
        return await operation();
      } finally {
        release();
      }
    };
    if (this.isReadOnly) return run();
    return withProjectWriterOperation(this, run);
  }

  private async syncDirectory(directoryPath: string): Promise<void> {
    const dirHandle = await open(directoryPath, fsConstants.O_RDONLY);
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  }

  private async verifyBlobOnDisk(blobPath: string, file: UploadedFileRecord, chunk: Buffer): Promise<void> {
    const handle = await open(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
        throw new Error('Unsafe persisted source file');
      }
      const hash = crypto.createHash('sha256');
      let totalBytes = 0;
      while (true) {
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
        if (bytesRead === 0) break;
        hash.update(chunk.subarray(0, bytesRead));
        totalBytes += bytesRead;
      }
      if (totalBytes !== file.sizeBytes || hash.digest('hex') !== file.sha256) {
        throw new Error(`Persisted source integrity check failed: ${file.fileId}`);
      }
    } finally {
      await handle.close();
    }
  }

  private async writeAllToHandle(handle: FileHandle, data: Buffer): Promise<void> {
    let offset = 0;
    while (offset < data.byteLength) {
      const { bytesWritten } = await handle.write(data, offset, data.byteLength - offset);
      if (bytesWritten <= 0) throw new Error('Short write to persisted blob');
      offset += bytesWritten;
    }
  }

  private readVerifiedBlobSync(fileId: string, expectedSizeBytes: number, expectedSha256: string): Buffer {
    const blobPath = path.join(this.dataRoot, 'source-bytes', `${fileId}.blob`);
    const blobFd = openSync(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let bytes: Buffer;
    try {
      const st = fstatSync(blobFd);
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
        throw new Error('Unsafe persisted source file');
      }
      bytes = readFileSync(blobFd);
    } finally {
      closeSync(blobFd);
    }
    if (bytes.length !== expectedSizeBytes || crypto.createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
      throw new Error(`Persisted source integrity check failed: ${fileId}`);
    }
    return bytes;
  }

  private async readVerifiedBlobAsync(fileId: string, expectedSizeBytes: number, expectedSha256: string): Promise<Buffer> {
    const blobPath = path.join(this.dataRoot, 'source-bytes', `${fileId}.blob`);
    const handle = await open(blobPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let bytes: Buffer;
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0) {
        throw new Error('Unsafe persisted source file');
      }
      bytes = await handle.readFile();
    } finally {
      await handle.close();
    }
    if (bytes.length !== expectedSizeBytes || crypto.createHash('sha256').update(bytes).digest('hex') !== expectedSha256) {
      throw new Error(`Persisted source integrity check failed: ${fileId}`);
    }
    return bytes;
  }

  private getCachedBlob(fileId: string): Buffer | undefined {
    const existing = this.blobCache.get(fileId);
    if (!existing) return undefined;
    // Refresh LRU recency by moving to end of Map iteration order.
    this.blobCache.delete(fileId);
    this.blobCache.set(fileId, existing);
    return existing;
  }

  private setCachedBlob(fileId: string, bytes: Buffer): boolean {
    if (this.maxBlobCacheBytes <= 0 || bytes.byteLength > this.maxBlobCacheBytes) {
      return false;
    }
    const existing = this.blobCache.get(fileId);
    if (existing) {
      this.blobCacheBytes -= existing.byteLength;
      this.blobCache.delete(fileId);
    }
    while (this.blobCacheBytes + bytes.byteLength > this.maxBlobCacheBytes && this.blobCache.size > 0) {
      const oldestKey = this.blobCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.blobCache.get(oldestKey);
      this.blobCache.delete(oldestKey);
      if (oldest) this.blobCacheBytes -= oldest.byteLength;
    }
    this.blobCache.set(fileId, bytes);
    this.blobCacheBytes += bytes.byteLength;
    return true;
  }

  private async persist(): Promise<void> {
    this.assertWritable();
    if (!this.initialized) return;
    if (this.persistenceUncertain) {
      this.restoreCommittedWorkspace();
      throw new Error('PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED');
    }
    const workspace: PersistedWorkspace = {
      schemaVersion: 1,
      projects: [...this.projects.values()],
      files: [...this.files.values()],
      idmlReports: [...this.idmlReports.entries()],
      articles: [...this.articles.entries()],
      issuePlans: [...this.issuePlans.entries()],
      designProfiles: [...this.designProfiles.entries()],
      issueCompositions: [...this.issueCompositions.entries()],
      ...(this.issuePlanTransitions.length > 0 ? { issuePlanTransitions: [...this.issuePlanTransitions] } : {}),
      designDnaStates: [...this.designDnaStates.entries()],
    };
    const serializedManifest = Buffer.from(JSON.stringify(workspace), 'utf8');
    if (serializedManifest.byteLength > this.maxManifestBytes) {
      this.restoreCommittedWorkspace();
      throw new Error(
        `CALISMA_ALANI_MANIFEST_LIMITI_ASILDI: Çalışma alanı manifest boyutu (${serializedManifest.byteLength} bayt) desteklenen sınırı (${this.maxManifestBytes} bayt) aşıyor.`,
      );
    }
    const target = path.join(this.dataRoot, 'workspace-v1.json');
    const temporary = path.join(this.dataRoot, `.workspace-${crypto.randomUUID()}.tmp`);
    let renamed = false;
    try {
      await this.fault?.('manifest-write');
      const handle = await open(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      try {
        await handle.writeFile(serializedManifest);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await this.fault?.('manifest-rename');
      await rename(temporary, target);
      renamed = true;
      const dirHandle = await open(this.dataRoot, fsConstants.O_RDONLY);
      try {
        await this.fault?.('manifest-directory-fsync');
        await dirHandle.sync();
      } finally {
        await dirHandle.close();
      }
      this.rememberCommittedWorkspace(workspace);
    } catch (error) {
      if (!renamed) {
        try { await unlink(temporary); } catch { /* best effort temp cleanup */ }
      }
      if (renamed) this.persistenceUncertain = true;
      this.restoreCommittedWorkspace();
      throw error;
    }
  }

  private reconcileSourceStorageDirectory(): void {
    const blobsDir = path.join(this.dataRoot, 'source-bytes');
    let entries: string[];
    try {
      entries = readdirSync(blobsDir);
    } catch {
      this.accountingReliable = false;
      this.accountingUnreliableReason = 'SOURCE_STORAGE_DIRECTORY_UNREADABLE';
      return;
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

    const seenActiveIds = new Set<string>();
    const seenInodes = new Set<string>();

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
      if (this.activeFileIds.has(stem)) {
        const manifestRecord = this.files.get(stem);
        if (!manifestRecord || st.size !== manifestRecord.sizeBytes) {
          recordUnreliable('ACTIVE_BLOB_METADATA_INCONSISTENCY');
        }
        activeBytes += st.size;
        seenActiveIds.add(stem);
        continue;
      }

      const manifestRecord = this.files.get(stem);
      if (manifestRecord !== undefined) {
        if (manifestRecord.status === 'rejected' || manifestRecord.status === 'unsupported') {
          retainedLegacyBytes += st.size;
          retainedLegacyBlobCount += 1;
          if (st.size !== manifestRecord.sizeBytes) {
            recordUnreliable('RETAINED_LEGACY_BLOB_SIZE_MISMATCH');
          }
        } else {
          unreferencedBytes += st.size;
          unreferencedBlobCount += 1;
          recordUnreliable('MANIFEST_ACTIVE_BLOB_STATE_MISMATCH');
        }
        continue;
      }

      unreferencedBytes += st.size;
      unreferencedBlobCount += 1;
    }

    if (seenActiveIds.size !== this.activeFileIds.size) {
      recordUnreliable('ACTIVE_BLOB_MISSING_ON_DISK');
    }

    const total = activeBytes + retainedLegacyBytes + unreferencedBytes;
    if (!Number.isSafeInteger(activeBytes) || !Number.isSafeInteger(retainedLegacyBytes) ||
        !Number.isSafeInteger(unreferencedBytes) || !Number.isSafeInteger(total)) {
      recordUnreliable('STORAGE_ACCOUNTING_OVERFLOW');
    }

    this.activeBlobBytes = activeBytes;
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
        `CALISMA_ALANI_DEPOLAMA_MUHASEBESI_GUVENILIR_DEGIL: Kaynak depolama muhasebesi doğrulanamadı (${this.accountingUnreliableReason ?? 'UNKNOWN'}); yeni depolama artıran yazmalar durduruldu.`
      );
    }
    if (this.activeFileIds.size + 1 > this.maxStoredFiles) {
      throw new Error(
        `CALISMA_ALANI_DOSYA_LIMITI_ASILDI: Çalışma alanında en fazla ${this.maxStoredFiles} kaynak dosya saklanabilir.`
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
        'CALISMA_ALANI_DEPOLAMA_MUHASEBESI_GUVENILIR_DEGIL: Kaynak depolama muhasebesi doğrulanamadı (STORAGE_ACCOUNTING_OVERFLOW); yeni depolama artıran yazmalar durduruldu.'
      );
    }
    if (totalAccountedBytes + incomingBytes > this.maxStoredBytes) {
      throw new Error(
        `CALISMA_ALANI_DEPOLAMA_LIMITI_ASILDI: Çalışma alanı depolama kotası (${this.maxStoredBytes} bayt) aşıldı.`
      );
    }
  }

  private async persistAcceptedBlobFromBuffer(
    fileId: string,
    buffer: Buffer,
  ): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
    this.assertWritable();
    this.assertWorkspaceQuota(buffer.byteLength);
    const blobPath = path.join(this.dataRoot, 'source-bytes', `${fileId}.blob`);
    const hash = crypto.createHash('sha256');
    let handle: FileHandle | null = null;
    let fileCreated = false;
    try {
      handle = await open(blobPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      fileCreated = true;
      for (let offset = 0; offset < buffer.byteLength; offset += STREAM_CHUNK_BYTES) {
        const slice = buffer.subarray(offset, Math.min(offset + STREAM_CHUNK_BYTES, buffer.byteLength));
        hash.update(slice);
        await this.writeAllToHandle(handle, slice);
      }
      await handle.sync();
      await handle.close();
      handle = null;
      await this.syncDirectory(path.dirname(blobPath));
    } catch (error) {
      if (handle !== null) {
        try { await handle.close(); } catch { /* ignore close error */ }
      }
      if (fileCreated) {
        await this.cleanupOrRetainUnreferencedBlob(blobPath, buffer.byteLength);
      }
      throw error;
    }
    this.activeFileIds.add(fileId);
    this.activeBlobBytes += buffer.byteLength;
    return { blobPath, byteLength: buffer.byteLength, sha256: hash.digest('hex') };
  }

  private async persistAcceptedBlobFromFile(
    fileId: string,
    sourceFilePath: string,
    expectedBytes: number,
  ): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
    this.assertWritable();
    this.assertWorkspaceQuota(expectedBytes);
    const blobPath = path.join(this.dataRoot, 'source-bytes', `${fileId}.blob`);
    const srcHandle = await open(sourceFilePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const srcStat = await srcHandle.stat();
      if (!srcStat.isFile() || srcStat.nlink !== 1 || (srcStat.mode & 0o077) !== 0) {
        throw new Error('Unsafe temporary upload source file');
      }
      if (srcStat.size !== expectedBytes) {
        this.assertWorkspaceQuota(srcStat.size);
      }
      const hash = crypto.createHash('sha256');
      let sizeBytes = 0;
      const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
      let outHandle: FileHandle | null = null;
      let fileCreated = false;
      try {
        outHandle = await open(blobPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
        fileCreated = true;
        while (true) {
          const { bytesRead } = await srcHandle.read(chunk, 0, chunk.length, null);
          if (bytesRead === 0) break;
          const slice = chunk.subarray(0, bytesRead);
          hash.update(slice);
          await this.writeAllToHandle(outHandle, slice);
          sizeBytes += bytesRead;
        }
        await outHandle.sync();
        await outHandle.close();
        outHandle = null;
        await this.syncDirectory(path.dirname(blobPath));
      } catch (error) {
        if (outHandle !== null) {
          try { await outHandle.close(); } catch { /* ignore close error */ }
        }
        if (fileCreated) {
          await this.cleanupOrRetainUnreferencedBlob(blobPath, Math.max(sizeBytes, srcStat.size));
        }
        throw error;
      }
      this.activeFileIds.add(fileId);
      this.activeBlobBytes += sizeBytes;
      return { blobPath, byteLength: sizeBytes, sha256: hash.digest('hex') };
    } finally {
      await srcHandle.close();
    }
  }

  private async cleanupOrRetainUnreferencedBlob(blobPath: string, fallbackBytes: number): Promise<void> {
    this.assertWritable();
    try {
      await this.fault?.('blob-cleanup');
      await unlink(blobPath);
      return;
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
    }
    let retainedBytes = fallbackBytes;
    try {
      const st = await lstat(blobPath);
      if (st.isFile() && !st.isSymbolicLink() && Number.isSafeInteger(st.size) && st.size >= 0) {
        retainedBytes = Math.max(st.size, fallbackBytes);
      }
    } catch {
      // Retain conservative fallbackBytes when stat cannot confirm length.
    }
    this.unreferencedBlobBytes += retainedBytes;
    this.unreferencedBlobCount += 1;
  }

  private async persistWithBlobCleanup(blobPath: string, blobSizeBytes: number): Promise<void> {
    try {
      await this.persist();
    } catch (error) {
      if (this.persistenceUncertain) {
        // Post-rename durability is uncertain: preserve the .blob on disk and retain its
        // physical bytes in accounting since activeBlobBytes was rolled back.
        this.unreferencedBlobBytes += blobSizeBytes;
        this.unreferencedBlobCount += 1;
      } else {
        await this.cleanupOrRetainUnreferencedBlob(blobPath, blobSizeBytes);
      }
      throw error;
    }
  }

  private rememberCommittedWorkspace(workspace: PersistedWorkspace): void {
    this.committedWorkspace = structuredClone(workspace);
    this.committedActiveFileIds = new Set(this.activeFileIds);
    this.committedActiveBlobBytes = this.activeBlobBytes;
  }

  private restoreCommittedWorkspace(): void {
    if (!this.committedWorkspace) return;
    const state = this.committedWorkspace;
    this.projects = new Map(state.projects.map((value) => [value.projectId, value]));
    this.files = new Map(state.files.map((value) => [value.fileId, value]));
    this.activeFileIds = new Set(this.committedActiveFileIds);
    this.activeBlobBytes = this.committedActiveBlobBytes;
    this.idmlReports = new Map(state.idmlReports);
    this.articles = new Map(state.articles);
    this.issuePlans = new Map(state.issuePlans);
    this.designProfiles = new Map(state.designProfiles);
    this.issueCompositions = new Map(state.issueCompositions ?? []);
    this.issuePlanTransitions = [...(state.issuePlanTransitions ?? [])];
    this.designDnaStates = new Map(state.designDnaStates ?? []);
    this.blobCache.clear();
    this.blobCacheBytes = 0;
    this.derivedArchetypeCache.clear();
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
  return a.compositionId === b.compositionId && a.jobId === b.jobId && a.projectId === b.projectId &&
    a.planId === b.planId && a.planVersion === b.planVersion && a.idmlSourceFileId === b.idmlSourceFileId &&
    a.idmlSourceSha256 === b.idmlSourceSha256 && JSON.stringify(a.articles) === JSON.stringify(b.articles) &&
    a.requestDigest === b.requestDigest;
}

function canAdvanceComposition(from: CompositionV2['lifecycleStatus'], to: CompositionV2['lifecycleStatus']): boolean {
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
