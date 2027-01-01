import { wordIntakeStatus } from './production/word-intake-status.ts';
import {sourceImageType} from './print-images.ts';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { constants as fsConstants, openSync, closeSync, writeFileSync, renameSync, lstatSync, fsyncSync, existsSync, unlinkSync } from 'node:fs';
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
import { inspectIdmlBuffer } from '../../packages/idml-core/src/index.ts';
import { parseDocxBuffer } from '../../packages/docx-core/src/index.ts';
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
  assertDesignDnaStateVersion,
  buildProjectDesignDnaSummary,
} from './design-dna-state.ts';
import { transitionActiveDesignEraState } from './design-dna-active-era.ts';
import { type PersistedWorkspace } from './project-store-contract.ts';
import { assertProjectRepositoryStoreRoot, assertProjectRepositoryWritable, isProjectRepositoryBound, withProjectWriterOperation } from './writer-authority.ts';
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  PaginationValidationError,
  computeArticleTypographyAudit,
  decodePageCursor,
  encodePageCursor,
  getArticleTypographyAuditFromCache,
  getDerivedArchetypesForReport,
  normalizePageLimit,
  toIdmlInspectionReportSummary,
  toStructuredArticleSummary,
  type ArticleTypographyDirectionAudit,
  type DerivedArchetypeCacheEntry,
  type IdmlInspectionReportSummary,
  type PaginatedPageResult,
  type ProjectOverviewCounts,
  type ProjectOverviewResponse,
  type ProjectProjectionState,
  type ProjectWorkspaceSnapshot,
  type StructuredArticleSummary,
} from './r06/project-projections.ts';

export type { ArticleTypographyDirectionAudit };

import {
  findCompositionRecordByJobId,
  listPlanTransitionRecords,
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
  ensureWritablePrivateDirectory,
  loadPersistedWorkspaceFromDisk,
  reconcileSourceStorageDirectoryState,
  requireExistingPrivateDirectory,
  sanitizeFilename,
  validateIncomingSourceFile,
  type ProjectRepositoryFaultStage,
  type SourceStorageAccountingSnapshot,
  type SourceStorageAccountingUnreliableReason,
} from './r06/source-storage.ts';

export {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  PaginationValidationError,
  WorkspaceNotInitializedError,
  decodePageCursor,
  encodePageCursor,
  normalizePageLimit,
  sanitizeFilename,
  toIdmlInspectionReportSummary,
  toStructuredArticleSummary,
};
export type {
  IdmlInspectionReportSummary,
  PaginatedPageResult,
  ProjectOverviewCounts,
  ProjectOverviewResponse,
  ProjectRepositoryFaultStage,
  ProjectWorkspaceSnapshot,
  SourceStorageAccountingSnapshot,
  SourceStorageAccountingUnreliableReason,
  StructuredArticleSummary,
};

const MAX_WORKSPACE_MANIFEST_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_WORKSPACE_STORED_FILES = 256;
const DEFAULT_MAX_WORKSPACE_STORED_BYTES = 256 * 1024 * 1024;

export type ProjectRepositoryAccessMode = 'read-write' | 'read-only';

export interface ProjectRepositoryOptions {
  accessMode?: ProjectRepositoryAccessMode;
}

export interface ProjectRepositoryLimits extends ProjectRepositoryOptions {
  maxStoredFiles?: number;
  maxStoredBytes?: number;
  maxManifestBytes?: number;
}

interface IncomingFileMetadata {
  fileId: string;
  projectId: string;
  originalName: string;
  sanitizedName: string;
  sizeBytes: number;
  sha256: string;
  uploadedAt: string;
  isSampleData: boolean;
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
  private fileBuffers = new Map<string, Buffer>();
  private idmlReports = new Map<string, IdmlInspectionReport>();
  private articles = new Map<string, StructuredArticle>();
  private issuePlans = new Map<string, VersionedIssuePlan>();
  private designProfiles = new Map<string, DesignProfile>();
  private issueCompositions = new Map<string, IssueCompositionRecord>();
  private issuePlanTransitions: IssuePlanTransitionAuditRecord[] = [];
  private designDnaStates = new Map<string, PersistedProjectDesignDnaState>();
  private derivedArchetypeCache = new Map<string, DerivedArchetypeCacheEntry>();
  private filesByProject = new Map<string, Set<string>>();
  private idmlReportsByProject = new Map<string, Set<string>>();
  private articlesByProject = new Map<string, Set<string>>();
  private articleIdByFileId = new Map<string, string>();
  private issuePlansByProject = new Map<string, Set<string>>();
  private issueCompositionsByProject = new Map<string, Set<string>>();
  private projectRevisions = new Map<string, number>();
  private committedProjectRevisions = new Map<string, number>();
  private articleTypographyAudits = new Map<string, ArticleTypographyDirectionAudit>();
  private committedWorkspace: PersistedWorkspace | null = null;
  private committedFileBuffers = new Map<string, Buffer>();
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
  private dataRoot: string;
  private readonly maxStoredFiles: number;
  private readonly maxStoredBytes: number;
  private readonly maxManifestBytes: number;
  private readonly accessModeValue: ProjectRepositoryAccessMode;

  constructor(
    dataRoot = path.join(os.homedir(), '.local', 'share', 'folioweave', 'projects-v1'),
    private readonly fault?: (stage: ProjectRepositoryFaultStage) => void,
    limits: ProjectRepositoryLimits = {},
  ) {
    if (!path.isAbsolute(dataRoot)) throw new Error('Project data root must be absolute');
    this.dataRoot = path.resolve(dataRoot);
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

  private loadPersistedWorkspace(
    blobsDir: string,
    manifestPath: string,
    validateBlobsDirBeforeReading?: () => void,
  ): PersistedWorkspace {
    const { validated, loadedBuffers } = loadPersistedWorkspaceFromDisk(
      blobsDir,
      manifestPath,
      this.maxManifestBytes,
      validateBlobsDirBeforeReading,
    );
    for (const [id, project] of validated.projectsById) this.projects.set(id, project);
    for (const [id, file] of validated.filesById) this.files.set(id, file);
    for (const [id, bytes] of loadedBuffers) this.fileBuffers.set(id, bytes);
    for (const [id, value] of validated.idmlReportsById) this.idmlReports.set(id, value);
    for (const [id, value] of validated.articlesById) this.articles.set(id, value);
    for (const [id, value] of validated.issuePlansById) this.issuePlans.set(id, value);
    for (const [id, value] of validated.designProfilesByProjectId) this.designProfiles.set(id, value);
    for (const [id, value] of validated.issueCompositionsById) this.issueCompositions.set(id, value);
    this.issuePlanTransitions = [...validated.issuePlanTransitions];
    for (const [id, value] of validated.designDnaStatesByProjectId) this.designDnaStates.set(id, value);
    this.rebuildSecondaryIndexes();
    for (const projectId of this.projects.keys()) {
      if (!this.projectRevisions.has(projectId)) {
        this.projectRevisions.set(projectId, 1);
      }
    }
    return validated.workspace;
  }

  private async initializeWorkspace(readOnly = false): Promise<void> {
    if (this.initialized) return;
    this.derivedArchetypeCache.clear();
    this.articleTypographyAudits.clear();
    const blobsDir = path.join(this.dataRoot, 'source-bytes');
    const manifestPath = path.join(this.dataRoot, 'workspace-v1.json');
    this.prepareWorkspaceDirectories(blobsDir, readOnly);
    if (this.tryInitializeFromManifest(blobsDir, manifestPath, readOnly)) return;

    this.reconcileSourceStorageDirectory();
    await this.seedDemoWorkspace();
    this.initialized = true;
    this.persist();
  }

  private prepareWorkspaceDirectories(blobsDir: string, readOnly: boolean): void {
    if (readOnly) {
      requireExistingPrivateDirectory(this.dataRoot, 'project persistence root');
      requireExistingPrivateDirectory(blobsDir, 'project source storage directory');
      return;
    }
    this.assertWritable();
    ensureWritablePrivateDirectory(this.dataRoot, 'project persistence root');
    ensureWritablePrivateDirectory(blobsDir, 'project source storage directory');
  }

  private tryInitializeFromManifest(blobsDir: string, manifestPath: string, readOnly: boolean): boolean {
    try {
      const parsed = this.loadPersistedWorkspace(blobsDir, manifestPath);
      this.reconcileSourceStorageDirectory();
      this.initialized = true;
      this.rememberCommittedWorkspace(parsed);
      return true;
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(manifestPath);
      if (missing && !readOnly) return false;
      this.resetUninitializedState();
      if (missing) {
        throw new WorkspaceNotInitializedError('WORKSPACE_NOT_INITIALIZED: FolioWeave workspace is not initialized (workspace-v1.json manifest is missing); start the application once before launching MCP.');
      }
      throw error;
    }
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
    this.ensureProjectIndexBuckets(demoProjectId);
    this.projectRevisions.set(demoProjectId, 1);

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
    this.addToProjectIndex(this.issuePlansByProject, demoProjectId, demoPlan.planId);
    this.bumpProjectRevision(demoProjectId);
  }

  private resetUninitializedState(): void {
    this.projects.clear();
    this.files.clear();
    this.fileBuffers.clear();
    this.idmlReports.clear();
    this.articles.clear();
    this.issuePlans.clear();
    this.designProfiles.clear();
    this.issueCompositions.clear();
    this.issuePlanTransitions = [];
    this.designDnaStates.clear();
    this.derivedArchetypeCache.clear();
    this.clearSecondaryIndexes();
    this.projectRevisions.clear();
    this.committedProjectRevisions.clear();
    this.articleTypographyAudits.clear();
    this.committedWorkspace = null;
    this.committedFileBuffers.clear();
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

  private runWritableMutation<T>(mutate: () => T): T {
    this.assertWritable();
    const result = this.withWorkspaceRollback(mutate);
    this.persist();
    return result;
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

  private clearSecondaryIndexes(): void {
    this.filesByProject.clear();
    this.idmlReportsByProject.clear();
    this.articlesByProject.clear();
    this.articleIdByFileId.clear();
    this.issuePlansByProject.clear();
    this.issueCompositionsByProject.clear();
  }

  private ensureProjectIndexBuckets(projectId: string): void {
    if (!this.filesByProject.has(projectId)) this.filesByProject.set(projectId, new Set());
    if (!this.idmlReportsByProject.has(projectId)) this.idmlReportsByProject.set(projectId, new Set());
    if (!this.articlesByProject.has(projectId)) this.articlesByProject.set(projectId, new Set());
    if (!this.issuePlansByProject.has(projectId)) this.issuePlansByProject.set(projectId, new Set());
    if (!this.issueCompositionsByProject.has(projectId)) this.issueCompositionsByProject.set(projectId, new Set());
  }

  private addToProjectIndex(index: Map<string, Set<string>>, projectId: string, itemId: string): void {
    let bucket = index.get(projectId);
    if (!bucket) {
      bucket = new Set<string>();
      index.set(projectId, bucket);
    }
    bucket.add(itemId);
  }

  private rebuildSecondaryIndexes(): void {
    this.clearSecondaryIndexes();
    for (const projectId of this.projects.keys()) {
      this.ensureProjectIndexBuckets(projectId);
    }
    for (const file of this.files.values()) {
      this.addToProjectIndex(this.filesByProject, file.projectId, file.fileId);
      if (this.idmlReports.has(file.fileId)) {
        this.addToProjectIndex(this.idmlReportsByProject, file.projectId, file.fileId);
      }
    }
    for (const article of this.articles.values()) {
      this.articleIdByFileId.set(article.sourceFileId, article.articleId);
      const sourceFile = this.files.get(article.sourceFileId);
      if (sourceFile) {
        this.addToProjectIndex(this.articlesByProject, sourceFile.projectId, article.articleId);
      }
    }
    for (const plan of this.issuePlans.values()) {
      this.addToProjectIndex(this.issuePlansByProject, plan.projectId, plan.planId);
    }
    for (const record of this.issueCompositions.values()) {
      this.addToProjectIndex(this.issueCompositionsByProject, record.projectId, record.compositionId);
    }
  }

  private bumpProjectRevision(projectId: string): number {
    const next = (this.projectRevisions.get(projectId) ?? 0) + 1;
    this.projectRevisions.set(projectId, next);
    return next;
  }

  getProjectRevision(projectId: string): number {
    return this.projectRevisions.get(projectId) ?? 0;
  }

  private paginateOrderedIds<T>(
    projectId: string,
    orderedIds: string[],
    resolveItem: (id: string) => T | undefined,
    options: { limit?: number; cursor?: string } = {},
  ): PaginatedPageResult<T> {
    const limit = normalizePageLimit(options.limit);
    let startIndex = 0;
    if (options.cursor !== undefined && options.cursor !== '') {
      const afterId = decodePageCursor(options.cursor);
      const foundIndex = orderedIds.indexOf(afterId);
      if (foundIndex === -1) {
        throw new PaginationValidationError(
          'INVALID_CURSOR',
          'Sayfalama imleci (cursor) bu proje koleksiyonu için geçersiz.',
        );
      }
      startIndex = foundIndex + 1;
    }
    const pageIds = orderedIds.slice(startIndex, startIndex + limit);
    const items: T[] = [];
    for (const id of pageIds) {
      const resolved = resolveItem(id);
      if (resolved !== undefined) items.push(resolved);
    }
    const hasMore = startIndex + pageIds.length < orderedIds.length;
    const lastId = pageIds[pageIds.length - 1];
    const nextCursor = hasMore && lastId ? encodePageCursor(lastId) : null;
    return {
      items,
      total: orderedIds.length,
      limit,
      hasMore,
      nextCursor,
      projectRevision: this.getProjectRevision(projectId),
    };
  }

  getProjectDesignProfile(projectId: string): DesignProfile | null {
    if (!this.projects.has(projectId)) return null;
    const designProfile = this.designProfiles.get(projectId);
    if (!designProfile) {
      throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
    }
    if (this.designDnaStates.has(projectId)) {
      return designProfile;
    }
    const reportIds = this.idmlReportsByProject.get(projectId);
    const derived: LayoutArchetype[] = [];
    if (reportIds) {
      for (const fileId of reportIds) {
        const report = this.idmlReports.get(fileId);
        if (report) {
          derived.push(...getDerivedArchetypesForReport(this.derivedArchetypeCache, report));
        }
      }
    }
    return {
      ...designProfile,
      archetypes: [...designProfile.archetypes, ...derived],
    };
  }

  getProjectArchetypes(projectId: string): LayoutArchetype[] {
    const profile = this.getProjectDesignProfile(projectId);
    return profile ? profile.archetypes : [];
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
    for (const fileId of this.filesByProject.get(projectId) ?? []) {
      const file = this.files.get(fileId);
      if (file) files.push(file);
    }
    const issuePlans: VersionedIssuePlan[] = [];
    for (const planId of this.issuePlansByProject.get(projectId) ?? []) {
      const plan = this.issuePlans.get(planId);
      if (plan) issuePlans.push(plan);
    }
    return {
      project,
      files,
      issuePlans,
      counts: {
        idmlReports: this.idmlReportsByProject.get(projectId)?.size ?? 0,
        articles: this.articlesByProject.get(projectId)?.size ?? 0,
        compositions: this.issueCompositionsByProject.get(projectId)?.size ?? 0,
      },
    };
  }

  getProjectOverviewV2(projectId: string): ProjectOverviewResponse | null {
    const project = this.projects.get(projectId);
    if (!project) return null;
    const designProfile = this.getProjectDesignProfile(projectId)!;
    const persistedDesignDna = this.designDnaStates.get(projectId);
    let idmlFiles = 0;
    let docxFiles = 0;
    let pdfFiles = 0;
    const fileIds = this.filesByProject.get(projectId) ?? new Set<string>();
    for (const fileId of fileIds) {
      const file = this.files.get(fileId);
      if (!file) continue;
      if (file.kind === 'idml') idmlFiles++;
      else if (file.kind === 'docx') docxFiles++;
      else if (file.kind === 'pdf') pdfFiles++;
    }
    return {
      project,
      projectRevision: this.getProjectRevision(projectId),
      counts: {
        files: fileIds.size,
        idmlFiles,
        docxFiles,
        pdfFiles,
        idmlReports: this.idmlReportsByProject.get(projectId)?.size ?? 0,
        articles: this.articlesByProject.get(projectId)?.size ?? 0,
        issuePlans: this.issuePlansByProject.get(projectId)?.size ?? 0,
        issueCompositions: this.issueCompositionsByProject.get(projectId)?.size ?? 0,
      },
      designProfile,
      ...(persistedDesignDna
        ? { designDna: buildProjectDesignDnaSummary(persistedDesignDna) }
        : {}),
    };
  }

  listProjectFilesPage(
    projectId: string,
    options: { limit?: number; cursor?: string } = {},
  ): PaginatedPageResult<UploadedFileRecord> | null {
    if (!this.projects.has(projectId)) return null;
    const orderedIds = [...(this.filesByProject.get(projectId) ?? [])];
    return this.paginateOrderedIds(projectId, orderedIds, (id) => this.files.get(id), options);
  }

  listProjectArticlesPage(
    projectId: string,
    options: { limit?: number; cursor?: string; fields?: 'summary' | 'full' } = {},
  ): PaginatedPageResult<StructuredArticle | StructuredArticleSummary> | null {
    if (!this.projects.has(projectId)) return null;
    const fields = options.fields ?? 'summary';
    if (fields !== 'summary' && fields !== 'full') {
      throw new PaginationValidationError('INVALID_FIELDS', 'fields parametresi "summary" veya "full" olmalıdır.');
    }
    const orderedIds = [...(this.articlesByProject.get(projectId) ?? [])];
    return this.paginateOrderedIds(
      projectId,
      orderedIds,
      (id) => {
        const article = this.articles.get(id);
        if (!article) return undefined;
        return fields === 'full' ? article : toStructuredArticleSummary(article);
      },
      options,
    );
  }

  listProjectIdmlReportsPage(
    projectId: string,
    options: { limit?: number; cursor?: string; fields?: 'summary' | 'full' } = {},
  ): PaginatedPageResult<IdmlInspectionReport | IdmlInspectionReportSummary> | null {
    if (!this.projects.has(projectId)) return null;
    const fields = options.fields ?? 'summary';
    if (fields !== 'summary' && fields !== 'full') {
      throw new PaginationValidationError('INVALID_FIELDS', 'fields parametresi "summary" veya "full" olmalıdır.');
    }
    const orderedIds = [...(this.idmlReportsByProject.get(projectId) ?? [])];
    return this.paginateOrderedIds(
      projectId,
      orderedIds,
      (id) => {
        const report = this.idmlReports.get(id);
        if (!report) return undefined;
        return fields === 'full' ? report : toIdmlInspectionReportSummary(report);
      },
      options,
    );
  }

  listProjectIssuePlansPage(
    projectId: string,
    options: { limit?: number; cursor?: string } = {},
  ): PaginatedPageResult<VersionedIssuePlan> | null {
    if (!this.projects.has(projectId)) return null;
    const orderedIds = [...(this.issuePlansByProject.get(projectId) ?? [])];
    return this.paginateOrderedIds(projectId, orderedIds, (id) => this.issuePlans.get(id), options);
  }

  listProjectCompositionsPage(
    projectId: string,
    options: { limit?: number; cursor?: string } = {},
  ): PaginatedPageResult<IssueCompositionRecord> | null {
    if (!this.projects.has(projectId)) return null;
    const orderedIds = [...(this.issueCompositionsByProject.get(projectId) ?? [])];
    return this.paginateOrderedIds(projectId, orderedIds, (id) => this.issueCompositions.get(id), options);
  }

  /** Read only the metadata needed by scoped query clients from an initialized owner. */
  getProjectMetadataSummary(projectId: string) {
    if (!this.initialized) return null;
    const project = this.projects.get(projectId);
    if (!project) return null;
    const fileCount = this.filesByProject.get(projectId)?.size ?? 0;
    const issuePlanCount = this.issuePlansByProject.get(projectId)?.size ?? 0;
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
    const { record, emptyCleanProfile, initialPlan } = buildCleanProjectRecords(input);
    this.projects.set(record.projectId, record);
    this.designProfiles.set(record.projectId, emptyCleanProfile);
    this.issuePlans.set(initialPlan.planId, initialPlan);
    this.ensureProjectIndexBuckets(record.projectId);
    this.addToProjectIndex(this.issuePlansByProject, record.projectId, initialPlan.planId);
    this.projectRevisions.set(record.projectId, 1);
    this.persist();
    return record;
  }

  getArticleTypographyAudit(articleOrId: StructuredArticle | string): ArticleTypographyDirectionAudit | undefined {
    const article = typeof articleOrId === 'string' ? this.articles.get(articleOrId) : articleOrId;
    if (!article) return undefined;
    return getArticleTypographyAuditFromCache(this.articleTypographyAudits, article);
  }

  getWorkspaceSnapshot(projectId: string): ProjectWorkspaceSnapshot | null {
    const project = this.projects.get(projectId);
    if (!project) return null;

    const files: UploadedFileRecord[] = [];
    for (const fileId of this.filesByProject.get(projectId) ?? []) {
      const f = this.files.get(fileId);
      if (f) files.push(f);
    }
    const idmlReports: Record<string, IdmlInspectionReport> = {};
    for (const fileId of this.idmlReportsByProject.get(projectId) ?? []) {
      const rep = this.idmlReports.get(fileId);
      if (rep) idmlReports[fileId] = rep;
    }
    const articles: StructuredArticle[] = [];
    const articleTypographyAudits: Record<string, ArticleTypographyDirectionAudit> = {};
    for (const articleId of this.articlesByProject.get(projectId) ?? []) {
      const a = this.articles.get(articleId);
      if (a) {
        articles.push(a);
        articleTypographyAudits[a.articleId] = getArticleTypographyAuditFromCache(
          this.articleTypographyAudits,
          a,
        );
      }
    }
    const issuePlans: VersionedIssuePlan[] = [];
    for (const planId of this.issuePlansByProject.get(projectId) ?? []) {
      const p = this.issuePlans.get(planId);
      if (p) issuePlans.push(p);
    }
    const issueCompositions = this.listIssueCompositions(projectId);
    const workspaceDesignProfile = this.getProjectDesignProfile(projectId)!;
    const persistedDesignDna = this.designDnaStates.get(projectId);

    return {
      project,
      files,
      idmlReports,
      articles,
      articleTypographyAudits,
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
      activeFileCount: this.fileBuffers.size,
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
    typographyAudit?: ArticleTypographyDirectionAudit;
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
    typographyAudit?: ArticleTypographyDirectionAudit;
    designDnaExtraction?: AutoDesignDnaExtractionStatus;
  }> {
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

    // Reject native binary .indd / .indt with honest message (Rule 6) without storing unused binary blobs.
    if (lower.endsWith('.indd') || lower.endsWith('.indt')) {
      return this.ingestUnsupportedBinary(meta);
    }
    if (lower.endsWith('.idml') || lower.endsWith('.zip')) {
      return this.ingestIdmlBuffer(meta, buffer);
    }
    if (lower.endsWith('.docx')) {
      return this.ingestDocxBuffer(meta, buffer);
    }
    if (lower.endsWith('.pdf')) {
      return this.ingestPdfBuffer(meta, buffer);
    }
    if (sourceImageType(lower)) {
      return this.ingestImageBuffer(meta, buffer, lower);
    }

    throw new Error(
      `DESTEKLENMEYEN_DOSYA_TURU: "${sanitizedName}" kabul edilmedi. İzin verilen türler: .idml, .docx, .pdf, .png, .jpg.`
    );
  }

  private ingestUnsupportedBinary(meta: IncomingFileMetadata): { file: UploadedFileRecord } {
    const record: UploadedFileRecord = {
      ...meta,
      kind: 'unsupported',
      mimeType: 'application/x-indesign',
      status: 'unsupported',
      proofKind: 'none',
      statusMessage:
        'Doğrudan .indd/.indt ikili (binary) dosyaları tarayıcıda ayrıştırılamaz. Lütfen InDesign üzerinden .idml olarak dışa aktarın veya Faz D yerel InDesign UXP adaptörünü bekleyin.',
    };
    this.files.set(meta.fileId, record);
    this.addToProjectIndex(this.filesByProject, meta.projectId, meta.fileId);
    this.bumpProjectRevision(meta.projectId);
    this.persist();
    return { file: record };
  }

  private async ingestIdmlBuffer(
    meta: IncomingFileMetadata,
    buffer: Buffer,
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport: IdmlInspectionReport;
    designDnaExtraction: AutoDesignDnaExtractionStatus;
  }> {
    let report: IdmlInspectionReport;
    try {
      report = await inspectIdmlBuffer(buffer, {
        fileId: meta.fileId,
        fileName: meta.sanitizedName,
        isSampleData: meta.isSampleData,
      });
    } catch (err) {
      const record: UploadedFileRecord = {
        ...meta,
        kind: 'idml',
        mimeType: 'application/octet-stream',
        status: 'rejected',
        proofKind: 'none',
        statusMessage: (err as Error).message,
      };
      this.files.set(meta.fileId, record);
      this.addToProjectIndex(this.filesByProject, meta.projectId, meta.fileId);
      this.bumpProjectRevision(meta.projectId);
      this.persist();
      throw err;
    }

    const { blobPath, byteLength } = this.persistAcceptedBlob(meta.fileId, buffer);
    const record: UploadedFileRecord = {
      ...meta,
      kind: 'idml',
      mimeType: 'application/vnd.adobe.indesign-idml-package',
      status: report.status,
      proofKind: 'approximate-structural-idml',
      statusMessage:
        report.findings.length > 0
          ? `IDML ayrıştırıldı (${report.findings.length} bulgu/uyarı mevcut).`
          : 'IDML yapısal olarak eksiksiz ayrıştırıldı.',
    };
    this.files.set(meta.fileId, record);
    this.idmlReports.set(meta.fileId, report);
    this.addToProjectIndex(this.filesByProject, meta.projectId, meta.fileId);
    this.addToProjectIndex(this.idmlReportsByProject, meta.projectId, meta.fileId);
    this.bumpProjectRevision(meta.projectId);
    this.persistWithBlobCleanup(blobPath, byteLength);
    const designDnaExtraction = this.maybeAutoExtractDesignDna(meta.projectId, meta.isSampleData, report);
    return { file: record, idmlReport: report, designDnaExtraction };
  }

  private maybeAutoExtractDesignDna(
    projectId: string,
    isSampleData: boolean,
    report: IdmlInspectionReport,
  ): AutoDesignDnaExtractionStatus {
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

  private async ingestDocxBuffer(
    meta: IncomingFileMetadata,
    buffer: Buffer,
  ): Promise<{
    file: UploadedFileRecord;
    article: StructuredArticle;
    typographyAudit: ArticleTypographyDirectionAudit;
  }> {
    const articleId = `art-${crypto.randomUUID().slice(0, 8)}`;
    let article: StructuredArticle;
    try {
      article = await parseDocxBuffer(buffer, {
        articleId,
        sourceFileId: meta.fileId,
        fileName: meta.sanitizedName,
        isSampleData: meta.isSampleData,
      });
    } catch (err) {
      const record: UploadedFileRecord = {
        ...meta,
        kind: 'docx',
        mimeType: 'application/octet-stream',
        status: 'rejected',
        proofKind: 'none',
        statusMessage: (err as Error).message,
      };
      this.files.set(meta.fileId, record);
      this.addToProjectIndex(this.filesByProject, meta.projectId, meta.fileId);
      this.bumpProjectRevision(meta.projectId);
      this.persist();
      throw err;
    }

    const status = await wordIntakeStatus(article, buffer);
    const { blobPath, byteLength } = this.persistAcceptedBlob(meta.fileId, buffer);
    const record: UploadedFileRecord = {
      ...meta,
      kind: 'docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      status,
      proofKind: 'none',
      statusMessage: `${article.segments.length} kaynak blok ve ${article.lossAccounting.totalWordsExtracted} kelime çıkarıldı.`,
    };
    this.files.set(meta.fileId, record);
    this.articles.set(articleId, article);
    this.addToProjectIndex(this.filesByProject, meta.projectId, meta.fileId);
    this.addToProjectIndex(this.articlesByProject, meta.projectId, articleId);
    this.articleIdByFileId.set(meta.fileId, articleId);
    const typographyAudit = computeArticleTypographyAudit(article);
    this.articleTypographyAudits.set(articleId, typographyAudit);
    this.bumpProjectRevision(meta.projectId);
    this.persistWithBlobCleanup(blobPath, byteLength);
    return { file: record, article, typographyAudit };
  }

  private ingestPdfBuffer(
    meta: IncomingFileMetadata,
    buffer: Buffer,
  ): { file: UploadedFileRecord } {
    const { blobPath, byteLength } = this.persistAcceptedBlob(meta.fileId, buffer);
    const record: UploadedFileRecord = {
      ...meta,
      kind: 'pdf',
      mimeType: 'application/pdf',
      status: 'parsed',
      proofKind: 'source-proof-pdf',
      statusMessage: 'Kullanıcı tarafından sağlanan kaynak PDF provası (Source Proof).',
    };
    this.files.set(meta.fileId, record);
    this.addToProjectIndex(this.filesByProject, meta.projectId, meta.fileId);
    this.bumpProjectRevision(meta.projectId);
    this.persistWithBlobCleanup(blobPath, byteLength);
    return { file: record };
  }

  private ingestImageBuffer(
    meta: IncomingFileMetadata,
    buffer: Buffer,
    lower: string,
  ): { file: UploadedFileRecord } {
    const { blobPath, byteLength } = this.persistAcceptedBlob(meta.fileId, buffer);
    const mimeType = sourceImageType(lower)!;
    const record: UploadedFileRecord = {
      ...meta,
      kind: 'image',
      mimeType,
      status: 'parsed',
      proofKind: 'none',
      statusMessage: 'Görsel varlığı kaynak bütünlüğü korunarak kaydedildi.',
    };
    this.files.set(meta.fileId, record);
    this.addToProjectIndex(this.filesByProject, meta.projectId, meta.fileId);
    this.bumpProjectRevision(meta.projectId);
    this.persistWithBlobCleanup(blobPath, byteLength);
    return { file: record };
  }

  getFile(fileId: string): UploadedFileRecord | undefined {
    return this.files.get(fileId);
  }

  getFileBuffer(fileId: string): Buffer | undefined {
    return this.fileBuffers.get(fileId);
  }

  getIdmlReport(fileId: string): IdmlInspectionReport | undefined {
    return this.idmlReports.get(fileId);
  }

  getArticleByFileId(fileId: string): StructuredArticle | undefined {
    const articleId = this.articleIdByFileId.get(fileId);
    if (articleId) return this.articles.get(articleId);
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
    const records: IssueCompositionRecord[] = [];
    for (const id of this.issueCompositionsByProject.get(projectId) ?? []) {
      const record = this.issueCompositions.get(id);
      if (record) records.push(record);
    }
    return records;
  }

  findCompositionByRequestDigest(projectId: string, requestDigest: string): IssueCompositionRecord | undefined {
    for (const id of this.issueCompositionsByProject.get(projectId) ?? []) {
      const record = this.issueCompositions.get(id);
      if (record && record.requestDigest === requestDigest) return record;
    }
    return undefined;
  }

  findCompositionByJobId(jobId: string): IssueCompositionRecord | undefined {
    return findCompositionRecordByJobId(this.issueCompositions, jobId);
  }

  saveIssueComposition(record: IssueCompositionRecord): void {
    this.assertWritable();
    const outcome = validateIssueCompositionWrite(this.getPlanStorageReadView(), record);
    if (outcome.action === 'noop') return;
    this.issueCompositions.set(outcome.record.compositionId, outcome.record);
    this.addToProjectIndex(this.issueCompositionsByProject, outcome.record.projectId, outcome.record.compositionId);
    this.bumpProjectRevision(outcome.record.projectId);
    this.persist();
  }

  listIssuePlanTransitions(planId: string): IssuePlanTransitionAuditRecord[] {
    return listPlanTransitionRecords(this.issuePlanTransitions, planId);
  }

  saveIssuePlan(plan: VersionedIssuePlan, transitionRecord?: IssuePlanTransitionAuditRecord): void {
    this.assertWritable();
    const validated = validateIssuePlanWrite(this.getPlanStorageReadView(), plan, transitionRecord);
    this.issuePlans.set(validated.plan.planId, validated.plan);
    this.addToProjectIndex(this.issuePlansByProject, validated.plan.projectId, validated.plan.planId);
    if (validated.transition) {
      this.issuePlanTransitions.push(validated.transition);
    }
    this.bumpProjectRevision(validated.plan.projectId);
    this.persist();
  }

  getValidationContextForProject(projectId: string) {
    if (!this.projects.has(projectId)) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
    }
    const knownArticleIds = new Set(this.articlesByProject.get(projectId) ?? []);
    const knownArchetypeIds = new Set(
      this.getProjectArchetypes(projectId).map((a) => a.archetypeId),
    );
    const inspectedIdmlByFileId = new Map<string, IdmlInspectionReport>();
    for (const fileId of this.idmlReportsByProject.get(projectId) ?? []) {
      const report = this.idmlReports.get(fileId);
      if (report) inspectedIdmlByFileId.set(fileId, report);
    }
    return {
      knownArticleIds,
      knownArchetypeIds,
      inspectedIdmlByFileId,
    };
  }

  private getDesignStateReadView(): DesignStateReadView {
    return {
      projects: this.projects,
      files: this.files,
      fileBuffers: this.fileBuffers,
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

  private getDesignStateForMutation(projectId: string, expectedStateVersion?: number): DesignStateReadView {
    // Stale reviews must still report the version conflict after a read-only reopen.
    const state = this.designDnaStates.get(projectId);
    if (state && expectedStateVersion !== undefined) assertDesignDnaStateVersion(state, expectedStateVersion);
    this.assertWritable();
    if (this.persistenceUncertain) throw new Error('PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED');
    return this.getDesignStateReadView();
  }

  extractDesignDna(
    projectId: string,
    options?: DesignDnaExtractionOptions,
  ): { designProfile: DesignProfile; designDna: ProjectDesignDnaSummary } {
    const { state, designProfile } = prepareDesignDnaExtraction(this.getDesignStateForMutation(projectId), projectId, options);
    return this.runWritableMutation(() => {
      this.designDnaStates.set(projectId, state);
      this.designProfiles.set(projectId, designProfile);
      this.bumpProjectRevision(projectId);
      return {
        designProfile,
        designDna: buildProjectDesignDnaSummary(state),
      };
    });
  }

  setActiveDesignEra(
    projectId: string,
    eraId: string,
    expectedStateVersion: number,
  ): { designProfile: DesignProfile; designDna: ProjectDesignDnaSummary } {
    this.getDesignStateForMutation(projectId, expectedStateVersion);
    const project = this.projects.get(projectId);
    if (!project) {
      throw new Error(`PROJE_BULUNAMADI: "${projectId}" kimlikli proje mevcut değil.`);
    }
    if (project.isSampleData) {
      throw new Error(
        'ORNEK_PROJE_SALT_OKUNUR: Örnek proje üzerinde aktif tasarım dönemi değiştirilemez.',
      );
    }
    const state = this.designDnaStates.get(projectId);
    const existingProfile = this.designProfiles.get(projectId);
    if (!state || !existingProfile) {
      throw new Error('DESIGN_DNA_NOT_EXTRACTED: Önce Tasarım DNA çıkarımı çalıştırılmalıdır.');
    }
    const { nextState, nextProfile, designDna } = transitionActiveDesignEraState({
      state,
      existingProfile,
      eraId,
      expectedStateVersion,
    });
    this.runWritableMutation(() => {
      this.designDnaStates.set(projectId, nextState);
      this.designProfiles.set(projectId, nextProfile);
      this.bumpProjectRevision(projectId);
    });
    return { designProfile: nextProfile, designDna };
  }

  reviewDesignDnaRule(
    projectId: string,
    ruleId: string,
    input: DesignDnaReviewInput,
  ) {
    const { updatedRule, nextState, nextProfile } = prepareDesignDnaRuleReview(
      this.getDesignStateForMutation(projectId, input.expectedStateVersion),
      projectId,
      ruleId,
      input,
    );
    this.runWritableMutation(() => {
      this.designDnaStates.set(projectId, nextState);
      this.designProfiles.set(projectId, nextProfile);
      this.bumpProjectRevision(projectId);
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
      this.getDesignStateForMutation(projectId, input.expectedStateVersion),
      projectId,
      archetypeId,
      input,
    );
    this.runWritableMutation(() => {
      this.designDnaStates.set(projectId, nextState);
      this.designProfiles.set(projectId, nextProfile);
      this.bumpProjectRevision(projectId);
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
    const { nextState, trace, chainVerification } = prepareDesignDnaOverride(
      this.getDesignStateForMutation(projectId, input.expectedStateVersion),
      projectId,
      input,
    );
    return this.runWritableMutation(() => {
      this.designDnaStates.set(projectId, nextState);
      this.bumpProjectRevision(projectId);
      return {
        trace,
        chainVerification,
        designDna: buildProjectDesignDnaSummary(nextState, input.targetDesignEraId),
      };
    });
  }

  private buildWorkspaceManifest(): PersistedWorkspace {
    return {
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
  }

  private withWorkspaceRollback<T>(operation: () => T): T {
    try {
      return operation();
    } catch (error) {
      this.restoreCommittedWorkspace();
      throw error;
    }
  }

  private persist(): void {
    this.withWorkspaceRollback(() => this.publishWorkspace());
  }

  private publishWorkspace(): void {
    this.assertWritable();
    if (!this.initialized) return;
    if (this.persistenceUncertain) {
      throw new Error('PERSISTENCE_STATE_UNCERTAIN_RESTART_REQUIRED');
    }
    const workspace = this.buildWorkspaceManifest();
    const serializedManifest = Buffer.from(JSON.stringify(workspace), 'utf8');
    if (serializedManifest.byteLength > this.maxManifestBytes) {
      throw new Error(
        `CALISMA_ALANI_MANIFEST_LIMITI_ASILDI: Çalışma alanı manifest boyutu (${serializedManifest.byteLength} bayt) desteklenen sınırı (${this.maxManifestBytes} bayt) aşıyor.`,
      );
    }
    const target = path.join(this.dataRoot, 'workspace-v1.json');
    const temporary = path.join(this.dataRoot, `.workspace-${crypto.randomUUID()}.tmp`);
    let renamed = false;
    try {
      this.fault?.('manifest-write');
      const fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      try {
        writeFileSync(fd, serializedManifest);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      this.fault?.('manifest-rename');
      renameSync(temporary, target);
      renamed = true;
      const directoryFd = openSync(this.dataRoot, fsConstants.O_RDONLY);
      try {
        this.fault?.('manifest-directory-fsync');
        fsyncSync(directoryFd);
      } finally { closeSync(directoryFd); }
      this.rememberCommittedWorkspace(workspace);
    } catch (error) {
      try { if (existsSync(temporary)) unlinkSync(temporary); } catch { /* best effort temp cleanup */ }
      if (renamed) this.persistenceUncertain = true;
      throw error;
    }
  }

  private reconcileSourceStorageDirectory(): void {
    const blobsDir = path.join(this.dataRoot, 'source-bytes');
    const result = reconcileSourceStorageDirectoryState(blobsDir, this.files, this.fileBuffers);
    if (!result) {
      this.accountingReliable = false;
      this.accountingUnreliableReason = 'SOURCE_STORAGE_DIRECTORY_UNREADABLE';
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
    if (this.fileBuffers.size + 1 > this.maxStoredFiles) {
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

  private persistAcceptedBlob(fileId: string, buffer: Buffer): { blobPath: string; byteLength: number } {
    this.assertWritable();
    this.assertWorkspaceQuota(buffer.byteLength);
    const immutableBytes = Buffer.from(buffer);
    const blobPath = path.join(this.dataRoot, 'source-bytes', `${fileId}.blob`);
    let fd: number | null = null;
    let fileCreated = false;
    try {
      fd = openSync(blobPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      fileCreated = true;
      writeFileSync(fd, immutableBytes);
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      const blobsDirectoryFd = openSync(path.dirname(blobPath), fsConstants.O_RDONLY);
      try { fsyncSync(blobsDirectoryFd); } finally { closeSync(blobsDirectoryFd); }
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore close error */ }
      }
      if (fileCreated) {
        this.cleanupOrRetainUnreferencedBlob(blobPath, immutableBytes.byteLength);
      }
      throw error;
    }
    this.fileBuffers.set(fileId, immutableBytes);
    this.activeBlobBytes += immutableBytes.byteLength;
    return { blobPath, byteLength: immutableBytes.byteLength };
  }

  private cleanupOrRetainUnreferencedBlob(blobPath: string, fallbackBytes: number): void {
    this.assertWritable();
    try {
      this.fault?.('blob-cleanup');
      unlinkSync(blobPath);
      return;
    } catch (cleanupError) {
      if ((cleanupError as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
    }
    let retainedBytes = fallbackBytes;
    try {
      const st = lstatSync(blobPath);
      if (st.isFile() && !st.isSymbolicLink() && Number.isSafeInteger(st.size) && st.size >= 0) {
        retainedBytes = Math.max(st.size, fallbackBytes);
      }
    } catch {
      // Retain conservative fallbackBytes when stat cannot confirm length.
    }
    this.unreferencedBlobBytes += retainedBytes;
    this.unreferencedBlobCount += 1;
  }

  private persistWithBlobCleanup(blobPath: string, blobSizeBytes: number): void {
    try {
      this.persist();
    } catch (error) {
      if (this.persistenceUncertain) {
        // Post-rename durability is uncertain: preserve the .blob on disk and retain its
        // physical bytes in accounting since activeBlobBytes was rolled back.
        this.unreferencedBlobBytes += blobSizeBytes;
        this.unreferencedBlobCount += 1;
      } else {
        this.cleanupOrRetainUnreferencedBlob(blobPath, blobSizeBytes);
      }
      throw error;
    }
  }

  private rememberCommittedWorkspace(workspace: PersistedWorkspace): void {
    this.committedWorkspace = structuredClone(workspace);
    const nextCommittedBuffers = new Map<string, Buffer>();
    for (const [id, bytes] of this.fileBuffers.entries()) {
      const existingCommitted = this.committedFileBuffers.get(id);
      nextCommittedBuffers.set(id, existingCommitted ?? Buffer.from(bytes));
    }
    this.committedFileBuffers = nextCommittedBuffers;
    this.committedActiveBlobBytes = this.activeBlobBytes;
    this.committedProjectRevisions = new Map(this.projectRevisions);
  }

  private restoreCommittedWorkspace(): void {
    if (!this.committedWorkspace) return;
    const state = this.committedWorkspace;
    this.projects = new Map(state.projects.map((value) => [value.projectId, value]));
    this.files = new Map(state.files.map((value) => [value.fileId, value]));
    this.fileBuffers = new Map(
      [...this.committedFileBuffers.entries()].map(([id, bytes]) => [id, Buffer.from(bytes)]),
    );
    this.activeBlobBytes = this.committedActiveBlobBytes;
    this.idmlReports = new Map(state.idmlReports);
    this.articles = new Map(state.articles);
    this.issuePlans = new Map(state.issuePlans);
    this.designProfiles = new Map(state.designProfiles);
    this.issueCompositions = new Map(state.issueCompositions ?? []);
    this.issuePlanTransitions = [...(state.issuePlanTransitions ?? [])];
    this.designDnaStates = new Map(state.designDnaStates ?? []);
    this.derivedArchetypeCache.clear();
    this.rebuildSecondaryIndexes();
    this.projectRevisions = new Map(this.committedProjectRevisions);
    this.articleTypographyAudits.clear();
  }
}

const defaultProjectRoot = process.env.FOLIOWEAVE_DATA_DIR
  ? path.join(path.resolve(process.env.FOLIOWEAVE_DATA_DIR), 'projects-v1')
  : process.env.NODE_TEST_CONTEXT
    ? path.join(os.tmpdir(), `folioweave-test-workspace-${process.pid}-${crypto.randomUUID()}`)
    : path.join(os.homedir(), '.local', 'share', 'folioweave', 'projects-v1');

export const projectRepository = new ProjectRepository(defaultProjectRoot);
