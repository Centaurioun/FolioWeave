import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import {
  DesignProfile,
  IdmlInspectionReport,
  IssueCompositionRecord,
  IssuePlanTransitionAuditRecord,
  LayoutArchetype,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  buildSampleSourceProofPdfBuffer,
  buildSyntheticDocxBuffer,
  buildSyntheticIdmlBuffer,
  getSampleDesignProfile,
} from '../../packages/fixtures/src/index.ts';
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
  PROJECT_SOURCE_FILE_ID,
  type PersistedWorkspace,
} from './project-store-contract.ts';
import {
  BoundedBlobLruCache,
  readVerifiedBlobAsync,
  readVerifiedBlobSync,
  unlinkOrMeasureUnreferencedBlob,
  writeBlobFileFromBuffer,
  writeBlobFileFromPrivateSource,
  writeWorkspaceManifestAtomically,
} from './repository-blob-io.ts';
import { scanSourceStorageDirectory } from './repository-storage-scan.ts';
import {
  createMissingManifestError,
  isMissingManifestError,
  loadAndVerifyPersistedWorkspace,
  prepareWorkspaceDirectories,
  resolveRepositoryLimits,
  type LoadedPersistedWorkspace,
} from './repository-workspace-io.ts';
import {
  dispatchIngestedSource,
  prepareFileSourceIngestion,
  type IncomingFileMetadata,
  type IngestSourceResult,
  type PreparedSourceIngestion,
} from './repository-ingestion.ts';
import { assertProjectRepositoryStoreRoot, assertProjectRepositoryWritable, isProjectRepositoryBound, withProjectWriterOperation } from './writer-authority.ts';
import {
  getProjectArchetypesProjection,
  getProjectMetadataSummaryProjection,
  getProjectOverviewProjection,
  getProjectValidationContextProjection,
  getProjectWorkspaceSnapshotProjection,
  type DerivedArchetypeCacheEntry,
  type ProjectProjectionState,
  type ProjectWorkspaceSnapshot,
} from './r06/project-projections.ts';

import {
  findCompositionRecordByJobId,
  findCompositionRecordByRequestDigest,
  listPlanTransitionRecords,
  listProjectIssueCompositions,
  validateIssueCompositionWrite,
  validateIssuePlanWrite,
  type PlanStorageReadView,
} from './r06/plan-storage.ts';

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
  WorkspaceNotInitializedError,
  buildCleanProjectRecords,
  buildDemoSeedPlan,
  sanitizeFilename,
  validateIncomingSourceFile,
  type ProjectRepositoryFaultStage,
  type SourceStorageAccountingSnapshot,
  type SourceStorageAccountingUnreliableReason,
} from './r06/source-storage.ts';

export { sanitizeFilename, WorkspaceNotInitializedError };
export type {
  ProjectRepositoryFaultStage,
  ProjectWorkspaceSnapshot,
  SourceStorageAccountingSnapshot,
  SourceStorageAccountingUnreliableReason,
};

export type ProjectRepositoryAccessMode = 'read-write' | 'read-only';

export interface ProjectRepositoryOptions {
  accessMode?: ProjectRepositoryAccessMode;
}

export interface ProjectRepositoryLimits extends ProjectRepositoryOptions {
  maxStoredFiles?: number;
  maxStoredBytes?: number;
  maxManifestBytes?: number;
  maxBlobCacheBytes?: number;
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
  private activeFileIds = new Set<string>();
  private idmlReports = new Map<string, IdmlInspectionReport>();
  private articles = new Map<string, StructuredArticle>();
  private issuePlans = new Map<string, VersionedIssuePlan>();
  private designProfiles = new Map<string, DesignProfile>();
  private issueCompositions = new Map<string, IssueCompositionRecord>();
  private issuePlanTransitions: IssuePlanTransitionAuditRecord[] = [];
  private designDnaStates = new Map<string, PersistedProjectDesignDnaState>();
  private derivedArchetypeCache = new Map<string, DerivedArchetypeCacheEntry>();
  private committedWorkspace: PersistedWorkspace | null = null;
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
  private readonly blobCache: BoundedBlobLruCache;
  private readonly accessModeValue: ProjectRepositoryAccessMode;

  constructor(
    dataRoot = path.join(os.homedir(), '.local', 'share', 'folioweave', 'projects-v1'),
    private readonly fault?: (stage: ProjectRepositoryFaultStage) => void | Promise<void>,
    limits: ProjectRepositoryLimits = {},
  ) {
    if (!path.isAbsolute(dataRoot)) throw new Error('Project data root must be absolute');
    this.dataRoot = path.resolve(dataRoot);
    const resolved = resolveRepositoryLimits(limits);
    this.maxStoredFiles = resolved.maxStoredFiles;
    this.maxStoredBytes = resolved.maxStoredBytes;
    this.maxManifestBytes = resolved.maxManifestBytes;
    this.blobCache = new BoundedBlobLruCache(resolved.maxBlobCacheBytes);
    this.accessModeValue = limits.accessMode ?? 'read-write';
  }

  getBlobCacheStats(): { entryCount: number; totalBytes: number; maxBytes: number } {
    return this.blobCache.getStats();
  }

  get isInitialized(): boolean {
    return this.initialized;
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

  private applyLoadedWorkspace(loaded: LoadedPersistedWorkspace): void {
    const { validated, activeFileIds, activeBlobBytes } = loaded;
    for (const [id, project] of validated.projectsById) this.projects.set(id, project);
    for (const [id, file] of validated.filesById) this.files.set(id, file);
    for (const fileId of activeFileIds) this.activeFileIds.add(fileId);
    this.activeBlobBytes += activeBlobBytes;
    for (const [id, value] of validated.idmlReportsById) this.idmlReports.set(id, value);
    for (const [id, value] of validated.articlesById) this.articles.set(id, value);
    for (const [id, value] of validated.issuePlansById) this.issuePlans.set(id, value);
    for (const [id, value] of validated.designProfilesByProjectId) this.designProfiles.set(id, value);
    for (const [id, value] of validated.issueCompositionsById) this.issueCompositions.set(id, value);
    this.issuePlanTransitions = [...validated.issuePlanTransitions];
    for (const [id, value] of validated.designDnaStatesByProjectId) this.designDnaStates.set(id, value);
    this.reconcileSourceStorageDirectory();
    this.initialized = true;
    this.rememberCommittedWorkspace(validated.workspace);
  }

  private async initializeWorkspace(readOnly = false): Promise<void> {
    if (this.initialized) return;
    this.derivedArchetypeCache.clear();
    const blobsDir = path.join(this.dataRoot, 'source-bytes');
    const manifestPath = path.join(this.dataRoot, 'workspace-v1.json');
    if (!readOnly) this.assertWritable();
    await prepareWorkspaceDirectories(this.dataRoot, blobsDir, readOnly);

    let manifestExists = false;
    try {
      const loaded = await loadAndVerifyPersistedWorkspace(
        manifestPath,
        blobsDir,
        this.maxManifestBytes,
        () => { manifestExists = true; },
      );
      this.applyLoadedWorkspace(loaded);
      return;
    } catch (error) {
      if (!isMissingManifestError(error, manifestExists)) {
        this.resetUninitializedState();
        throw error;
      }
      if (readOnly) {
        this.resetUninitializedState();
        throw createMissingManifestError();
      }
    }

    this.reconcileSourceStorageDirectory();
    await this.seedDemoWorkspace();
    this.initialized = true;
    await this.serializeWrite(() => this.persist());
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
    const idmlFile1 = Array.from(this.files.values()).find(
      (f) => f.projectId === demoProjectId && f.originalName.includes('yetim_oykulu')
    );
    const demoPlan = buildDemoSeedPlan(demoProjectId, now, resDocx1.article!, resDocx2.article!, idmlFile1);
    this.issuePlans.set(demoPlan.planId, demoPlan);
  }

  private resetUninitializedState(): void {
    this.projects.clear();
    this.files.clear();
    this.activeFileIds.clear();
    this.blobCache.clear();
    this.idmlReports.clear();
    this.articles.clear();
    this.issuePlans.clear();
    this.designProfiles.clear();
    this.issueCompositions.clear();
    this.issuePlanTransitions = [];
    this.designDnaStates.clear();
    this.derivedArchetypeCache.clear();
    this.committedWorkspace = null;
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

  private getProjectionState(): ProjectProjectionState {
    return {
      projects: this.projects,
      files: this.files,
      idmlReports: this.idmlReports,
      articles: this.articles,
      issuePlans: this.issuePlans,
      designProfiles: this.designProfiles,
      issueCompositions: this.issueCompositions,
      designDnaStates: this.designDnaStates,
      derivedArchetypeCache: this.derivedArchetypeCache,
    };
  }

  getProjectArchetypes(projectId: string): LayoutArchetype[] {
    return getProjectArchetypesProjection(this.getProjectionState(), projectId);
  }

  getProjectOverview(projectId: string): {
    project: ProjectRecord;
    files: UploadedFileRecord[];
    issuePlans: VersionedIssuePlan[];
    counts: { idmlReports: number; articles: number; compositions: number };
  } | null {
    return getProjectOverviewProjection(this.getProjectionState(), projectId);
  }

  /** Read only the metadata needed by scoped query clients from an initialized owner. */
  getProjectMetadataSummary(projectId: string) {
    return getProjectMetadataSummaryProjection(this.getProjectionState(), this.initialized, projectId);
  }

  async createProject(input: {
    name: string;
    publicationTitle: string;
    issnOrCode?: string;
  }): Promise<ProjectRecord> {
    this.assertWritable();
    return this.serializeWrite(async () => {
      this.assertWritable();
      const { record, emptyCleanProfile, initialPlan } = buildCleanProjectRecords(input);
      this.projects.set(record.projectId, record);
      this.designProfiles.set(record.projectId, emptyCleanProfile);
      this.issuePlans.set(initialPlan.planId, initialPlan);
      await this.persist();
      return record;
    });
  }

  getWorkspaceSnapshot(projectId: string): ProjectWorkspaceSnapshot | null {
    if (!this.projects.has(projectId)) return null;
    return getProjectWorkspaceSnapshotProjection(
      this.getProjectionState(),
      projectId,
      this.listIssueCompositions(projectId),
    );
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

  private runWriterScoped<T>(operation: () => Promise<T>): Promise<T> {
    if (this.isReadOnly) return operation();
    return withProjectWriterOperation(this, operation);
  }

  async ingestBuffer(
    projectId: string,
    originalName: string,
    buffer: Buffer,
    isSampleData: boolean,
  ): Promise<IngestSourceResult> {
    return this.runWriterScoped(async () => {
      this.assertWritable();
      if (!this.initialized) await this.ensureInitialized();
      return this.ingestBufferInternal(projectId, originalName, buffer, isSampleData);
    });
  }

  private async ingestBufferInternal(
    projectId: string,
    originalName: string,
    buffer: Buffer,
    isSampleData: boolean,
  ): Promise<IngestSourceResult> {
    this.assertWritable();
    if (!this.projects.has(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }

    const { sanitizedName, lower } = validateIncomingSourceFile(originalName, buffer);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const fileId = `file-${crypto.randomUUID().slice(0, 8)}`;
    const uploadedAt = new Date().toISOString();
    const meta: IncomingFileMetadata = {
      fileId,
      projectId,
      originalName,
      sanitizedName,
      sizeBytes: buffer.byteLength,
      sha256,
      uploadedAt,
      isSampleData,
    };

    return this.finalizeIngestedSource({
      meta,
      lower,
      loadParserBuffer: async () => buffer,
      writeAcceptedBlob: () => this.persistAcceptedBlobFromBuffer(fileId, buffer),
    });
  }

  async ingestFile(
    projectId: string,
    originalName: string,
    sourceFilePath: string,
    isSampleData: boolean,
  ): Promise<IngestSourceResult> {
    return this.runWriterScoped(async () => {
      this.assertWritable();
      if (!this.initialized && !this.initializing) await this.ensureInitialized();
      return this.ingestFileInternal(projectId, originalName, sourceFilePath, isSampleData);
    });
  }

  private async ingestFileInternal(
    projectId: string,
    originalName: string,
    sourceFilePath: string,
    isSampleData: boolean,
  ): Promise<IngestSourceResult> {
    this.assertWritable();
    if (!this.projects.has(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }
    const prepared = await prepareFileSourceIngestion({
      projectId,
      originalName,
      sourceFilePath,
      isSampleData,
      persistFromBuffer: (fileId, buffer) => this.persistAcceptedBlobFromBuffer(fileId, buffer),
      persistFromFile: (fileId, filePath, expectedBytes) =>
        this.persistAcceptedBlobFromFile(fileId, filePath, expectedBytes),
    });
    return this.finalizeIngestedSource(prepared);
  }

  private async finalizeIngestedSource(input: PreparedSourceIngestion): Promise<IngestSourceResult> {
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
      if (!this.initialized) return run();
      return this.serializeWrite(run);
    };

    return dispatchIngestedSource(input, {
      commitMetadata,
      commitAcceptedWithBlob,
      setFile: (fileId, record) => { this.files.set(fileId, record); },
      setIdmlReport: (fileId, report) => { this.idmlReports.set(fileId, report); },
      setArticle: (articleId, article) => { this.articles.set(articleId, article); },
      maybeAutoExtractDesignDna: (projectId, isSampleData, report) =>
        this.maybeAutoExtractDesignDna(projectId, isSampleData, report),
    });
  }

  private async maybeAutoExtractDesignDna(
    projectId: string,
    isSampleData: boolean,
    report: IdmlInspectionReport,
  ): Promise<AutoDesignDnaExtractionStatus> {
    const ownerProject = this.projects.get(projectId);
    if (
      isSampleData ||
      !ownerProject ||
      ownerProject.isSampleData ||
      this.designDnaStates.get(projectId)?.activeEraId.startsWith('fwref-') ||
      !report.spreads.some((spread) => spread.spreadType === 'document-spread')
    ) {
      return { status: 'skipped' };
    }
    try {
      const extracted = await this.extractDesignDna(projectId);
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

  getFile(fileId: string): UploadedFileRecord | undefined {
    return this.files.get(fileId);
  }

  private getActiveFileRecord(fileId: string): UploadedFileRecord | undefined {
    if (!PROJECT_SOURCE_FILE_ID.test(fileId)) return undefined;
    if (!this.activeFileIds.has(fileId)) return undefined;
    return this.files.get(fileId);
  }

  getFileBuffer(fileId: string): Buffer | undefined {
    const file = this.getActiveFileRecord(fileId);
    if (!file) return undefined;
    const cached = this.blobCache.get(fileId);
    if (cached) return cached;
    const bytes = readVerifiedBlobSync({ dataRoot: this.dataRoot, file });
    this.blobCache.set(fileId, bytes);
    return bytes;
  }

  async readFileBuffer(fileId: string): Promise<Buffer | undefined> {
    const file = this.getActiveFileRecord(fileId);
    if (!file) return undefined;
    const cached = this.blobCache.get(fileId);
    if (cached) return Buffer.from(cached);
    const bytes = await readVerifiedBlobAsync({ dataRoot: this.dataRoot, file });
    if (this.blobCache.set(fileId, bytes)) {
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

  private getPlanStorageReadView(): PlanStorageReadView {
    return {
      projects: this.projects,
      files: this.files,
      articles: this.articles,
      issuePlans: this.issuePlans,
      issueCompositions: this.issueCompositions,
    };
  }

  listIssueCompositions(projectId: string): IssueCompositionRecord[] {
    return listProjectIssueCompositions(this.issueCompositions, projectId);
  }

  findCompositionByRequestDigest(projectId: string, requestDigest: string): IssueCompositionRecord | undefined {
    return findCompositionRecordByRequestDigest(this.issueCompositions, projectId, requestDigest);
  }

  findCompositionByJobId(jobId: string): IssueCompositionRecord | undefined {
    return findCompositionRecordByJobId(this.issueCompositions, jobId);
  }

  async saveIssueComposition(record: IssueCompositionRecord): Promise<void> {
    this.assertWritable();
    return this.serializeWrite(async () => {
      this.assertWritable();
      const outcome = validateIssueCompositionWrite(this.getPlanStorageReadView(), record);
      if (outcome.action === 'noop') return;
      this.issueCompositions.set(outcome.record.compositionId, outcome.record);
      await this.persist();
    });
  }

  listIssuePlanTransitions(planId: string): IssuePlanTransitionAuditRecord[] {
    return listPlanTransitionRecords(this.issuePlanTransitions, planId);
  }

  async saveIssuePlan(plan: VersionedIssuePlan, transitionRecord?: IssuePlanTransitionAuditRecord): Promise<void> {
    this.assertWritable();
    return this.serializeWrite(async () => {
      this.assertWritable();
      const validated = validateIssuePlanWrite(this.getPlanStorageReadView(), plan, transitionRecord);
      this.issuePlans.set(validated.plan.planId, validated.plan);
      if (validated.transition) {
        this.issuePlanTransitions.push(validated.transition);
      }
      await this.persist();
    });
  }

  getValidationContextForProject(projectId: string) {
    return getProjectValidationContextProjection(this.getWorkspaceSnapshot(projectId), projectId);
  }

  private getDesignStateReadView(): DesignStateReadView {
    return {
      projects: this.projects,
      files: this.files,
      getFileBuffer: (fileId) => this.getFileBuffer(fileId),
      idmlReports: this.idmlReports,
      articles: this.articles,
      designProfiles: this.designProfiles,
      designDnaStates: this.designDnaStates,
    };
  }

  getDesignDnaSummary(projectId: string, eraId?: string): ProjectDesignDnaSummary | null {
    return getProjectDesignDnaSummaryView(this.getDesignStateReadView(), projectId, eraId);
  }

  /** Returns an era projection from one captured Design DNA state. */
  getDesignDnaProjection(projectId: string, eraId?: string): {
    eraFound: boolean;
    designDna: ProjectDesignDnaSummary | null;
    designProfile: DesignProfile | null;
  } | null {
    return getProjectDesignDnaProjectionView(this.getDesignStateReadView(), projectId, eraId);
  }

  /** Strictly read-only: projects an era-scoped DesignProfile without mutating state.activeEraId or persisted profile. */
  getDesignProfileForEra(projectId: string, eraId?: string): DesignProfile | null {
    return getProjectDesignProfileForEraView(this.getDesignStateReadView(), projectId, eraId);
  }

  /** Strictly read-only: builds and validates a DesignDnaConstraintBundle without mutating state. */
  buildProjectDesignDnaBundle(projectId: string, eraId?: string): DesignDnaConstraintBundle | null {
    return buildProjectDesignDnaBundleView(this.getDesignStateReadView(), projectId, eraId);
  }

  private async commitDesignDnaUpdate<T>(
    projectId: string,
    prepare: (view: DesignStateReadView) => {
      nextState: PersistedProjectDesignDnaState;
      nextProfile: DesignProfile;
      result: T;
    },
  ): Promise<T> {
    return this.serializeWrite(async () => {
      const { nextState, nextProfile, result } = prepare(this.getDesignStateReadView());
      this.assertWritable();
      this.designDnaStates.set(projectId, nextState);
      this.designProfiles.set(projectId, nextProfile);
      await this.persist();
      return result;
    });
  }

  async extractDesignDna(
    projectId: string,
    options?: DesignDnaExtractionOptions,
  ): Promise<{ designProfile: DesignProfile; designDna: ProjectDesignDnaSummary }> {
    return this.commitDesignDnaUpdate(projectId, (view) => {
      const { state, designProfile } = prepareDesignDnaExtraction(view, projectId, options);
      return {
        nextState: state,
        nextProfile: designProfile,
        result: { designProfile, designDna: buildProjectDesignDnaSummary(state) },
      };
    });
  }

  async reviewDesignDnaRule(
    projectId: string,
    ruleId: string,
    input: DesignDnaReviewInput,
  ) {
    return this.commitDesignDnaUpdate(projectId, (view) => {
      const { updatedRule, nextState, nextProfile } = prepareDesignDnaRuleReview(view, projectId, ruleId, input);
      return {
        nextState,
        nextProfile,
        result: { rule: updatedRule, ...buildDesignDnaReviewResponse(nextState, nextProfile, input.expectedEraId) },
      };
    });
  }

  async reviewDesignDnaArchetype(
    projectId: string,
    archetypeId: string,
    input: DesignDnaReviewInput,
  ) {
    return this.commitDesignDnaUpdate(projectId, (view) => {
      const { updatedArchetype, nextState, nextProfile } = prepareDesignDnaArchetypeReview(
        view,
        projectId,
        archetypeId,
        input,
      );
      return {
        nextState,
        nextProfile,
        result: {
          archetype: updatedArchetype,
          ...buildDesignDnaReviewResponse(nextState, nextProfile, input.expectedEraId),
        },
      };
    });
  }

  async recordDesignDnaOverride(
    projectId: string,
    input: DesignDnaOverrideInput,
  ): Promise<{
    trace: EditorialOverrideTrace;
    chainVerification: { valid: true; count: number } | { valid: false; error: string };
    designDna: ProjectDesignDnaSummary;
  }> {
    return this.serializeWrite(async () => {
      const { nextState, trace, chainVerification } = prepareDesignDnaOverride(
        this.getDesignStateReadView(),
        projectId,
        input,
      );
      this.assertWritable();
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
    try {
      await writeWorkspaceManifestAtomically({
        dataRoot: this.dataRoot,
        serializedManifest,
        fault: this.fault,
        onRenamed: () => {
          this.persistenceUncertain = true;
        },
      });
      this.rememberCommittedWorkspace(workspace);
    } catch (error) {
      this.restoreCommittedWorkspace();
      throw error;
    }
  }

  private reconcileSourceStorageDirectory(): void {
    const result = scanSourceStorageDirectory(
      path.join(this.dataRoot, 'source-bytes'),
      this.activeFileIds,
      this.files,
    );
    if (!result.readable) {
      this.accountingReliable = false;
      this.accountingUnreliableReason = result.accountingUnreliableReason;
      return;
    }
    this.activeBlobBytes = result.activeBlobBytes;
    this.retainedLegacyBlobBytes = result.retainedLegacyBlobBytes;
    this.retainedLegacyBlobCount = result.retainedLegacyBlobCount;
    this.unreferencedBlobBytes = result.unreferencedBlobBytes;
    this.unreferencedBlobCount = result.unreferencedBlobCount;
    this.accountingReliable = result.accountingReliable;
    this.accountingUnreliableReason = result.accountingUnreliableReason;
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

  private async persistAcceptedBlob(
    fileId: string,
    expectedBytes: number,
    writeBlob: (
      blobPath: string,
      onCleanupUnreferenced: (p: string, bytes: number) => Promise<void>,
    ) => Promise<{ blobPath: string; byteLength: number; sha256: string }>,
  ): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
    this.assertWritable();
    this.assertWorkspaceQuota(expectedBytes);
    const blobPath = path.join(this.dataRoot, 'source-bytes', `${fileId}.blob`);
    const written = await writeBlob(blobPath, (p, bytes) => this.cleanupOrRetainUnreferencedBlob(p, bytes));
    this.activeFileIds.add(fileId);
    this.activeBlobBytes += written.byteLength;
    return written;
  }

  private async persistAcceptedBlobFromBuffer(
    fileId: string,
    buffer: Buffer,
  ): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
    return this.persistAcceptedBlob(fileId, buffer.byteLength, (blobPath, onCleanupUnreferenced) =>
      writeBlobFileFromBuffer({ blobPath, buffer, onCleanupUnreferenced }),
    );
  }

  private async persistAcceptedBlobFromFile(
    fileId: string,
    sourceFilePath: string,
    expectedBytes: number,
  ): Promise<{ blobPath: string; byteLength: number; sha256: string }> {
    return this.persistAcceptedBlob(fileId, expectedBytes, (blobPath, onCleanupUnreferenced) =>
      writeBlobFileFromPrivateSource({
        blobPath,
        sourceFilePath,
        expectedBytes,
        assertQuota: (bytes) => this.assertWorkspaceQuota(bytes),
        onCleanupUnreferenced,
      }),
    );
  }

  private async cleanupOrRetainUnreferencedBlob(blobPath: string, fallbackBytes: number): Promise<void> {
    this.assertWritable();
    const outcome = await unlinkOrMeasureUnreferencedBlob(blobPath, fallbackBytes, this.fault);
    if (!outcome.unlinked) {
      this.unreferencedBlobBytes += outcome.retainedBytes;
      this.unreferencedBlobCount += 1;
    }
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
    this.derivedArchetypeCache.clear();
  }
}

const defaultProjectRoot = process.env.FOLIOWEAVE_DATA_DIR
  ? path.join(path.resolve(process.env.FOLIOWEAVE_DATA_DIR), 'projects-v1')
  : process.env.NODE_TEST_CONTEXT
    ? path.join(os.tmpdir(), `folioweave-test-workspace-${process.pid}-${crypto.randomUUID()}`)
    : path.join(os.homedir(), '.local', 'share', 'folioweave', 'projects-v1');

export const projectRepository = new ProjectRepository(defaultProjectRoot);
