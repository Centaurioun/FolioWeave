import {
  ArticleSummary,
  DesignProfile,
  IdmlInspectionReport,
  IdmlInspectionReportSummary,
  IssueCompositionRecord,
  LayoutArchetype,
  NormalizedUploadedFileRecord,
  normalizeUploadedFileProofKind,
  PaginatedArticleDetail,
  PaginatedIdmlInspectionReport,
  PaginationMeta,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
  WorkspaceSummary,
} from '../../packages/contracts/src/index.ts';
import {
  ARTICLE_DETAIL_MAX_RECORDS,
  DETAIL_MAX_BYTES,
  IDML_DETAIL_MAX_RECORDS,
  PaginationError,
  SNAPSHOT_MAX_RESPONSE_BYTES,
  SUMMARY_MAX_BYTES,
  SUMMARY_MAX_RECORDS,
  decodeAndValidatePaginationCursor,
  encodePaginationCursor,
  resolvePaginationBounds,
} from './pagination.ts';
import {
  PersistedProjectDesignDnaState,
  ProjectDesignDnaSummary,
  buildProjectDesignDnaSummary,
} from './design-dna-state.ts';
import type { ProjectWorkspaceSnapshot } from './repository.ts';

export function summarizeStructuredArticle(article: StructuredArticle): ArticleSummary {
  const { segments, ...rest } = article;
  const roles = new Set(segments.map((segment) => segment.role));
  return {
    ...rest,
    segmentCount: segments.length,
    segmentRoles: [...roles].sort(),
  };
}

export function summarizeIdmlInspectionReport(
  report: IdmlInspectionReport
): IdmlInspectionReportSummary {
  const { zipManifest: _zip, spreads: _spreads, stories: _stories, textFrames: _tf, imageFrames: _if, ...summary } = report;
  return summary;
}

export class ProjectIndexRegistry {
  readonly fileIds = new Map<string, string[]>();
  readonly idmlFileIds = new Map<string, string[]>();
  readonly articleIds = new Map<string, string[]>();
  readonly issuePlanIds = new Map<string, string[]>();
  readonly issueCompositionIds = new Map<string, string[]>();
  readonly revisions = new Map<string, number>();

  ensureProject(projectId: string): void {
    if (!this.fileIds.has(projectId)) this.fileIds.set(projectId, []);
    if (!this.idmlFileIds.has(projectId)) this.idmlFileIds.set(projectId, []);
    if (!this.articleIds.has(projectId)) this.articleIds.set(projectId, []);
    if (!this.issuePlanIds.has(projectId)) this.issuePlanIds.set(projectId, []);
    if (!this.issueCompositionIds.has(projectId)) this.issueCompositionIds.set(projectId, []);
    if (!this.revisions.has(projectId)) this.revisions.set(projectId, 1);
  }

  bumpRevision(projectId: string): void {
    this.revisions.set(projectId, (this.revisions.get(projectId) ?? 0) + 1);
  }

  getRevision(projectId: string): string {
    return `rev-${this.revisions.get(projectId) ?? 1}`;
  }

  indexFile(projectId: string, fileId: string): void {
    this.ensureProject(projectId);
    const list = this.fileIds.get(projectId)!;
    if (!list.includes(fileId)) list.push(fileId);
  }

  indexIdmlFile(projectId: string, fileId: string): void {
    this.ensureProject(projectId);
    const list = this.idmlFileIds.get(projectId)!;
    if (!list.includes(fileId)) list.push(fileId);
  }

  indexArticle(projectId: string, articleId: string): void {
    this.ensureProject(projectId);
    const list = this.articleIds.get(projectId)!;
    if (!list.includes(articleId)) list.push(articleId);
  }

  indexIssuePlan(projectId: string, planId: string): void {
    this.ensureProject(projectId);
    const list = this.issuePlanIds.get(projectId)!;
    if (!list.includes(planId)) list.push(planId);
  }

  indexIssueComposition(projectId: string, compositionId: string): void {
    this.ensureProject(projectId);
    const list = this.issueCompositionIds.get(projectId)!;
    if (!list.includes(compositionId)) list.push(compositionId);
  }

  clear(): void {
    this.fileIds.clear();
    this.idmlFileIds.clear();
    this.articleIds.clear();
    this.issuePlanIds.clear();
    this.issueCompositionIds.clear();
    this.revisions.clear();
  }

  rebuild(
    state: {
      projects: Map<string, ProjectRecord>;
      files: Map<string, UploadedFileRecord>;
      idmlReports: Map<string, IdmlInspectionReport>;
      articles: Map<string, StructuredArticle>;
      issuePlans: Map<string, VersionedIssuePlan>;
      issueCompositions: Map<string, IssueCompositionRecord>;
    },
    bumpExistingRevisions = false
  ): void {
    const previousRevisions = new Map(this.revisions);
    this.clear();

    for (const projectId of state.projects.keys()) {
      this.ensureProject(projectId);
      const prev = previousRevisions.get(projectId) ?? 0;
      this.revisions.set(projectId, bumpExistingRevisions ? prev + 1 : Math.max(1, prev));
    }
    for (const file of state.files.values()) {
      this.indexFile(file.projectId, file.fileId);
      if (state.idmlReports.has(file.fileId)) {
        this.indexIdmlFile(file.projectId, file.fileId);
      }
    }
    for (const article of state.articles.values()) {
      const sourceFile = state.files.get(article.sourceFileId);
      if (sourceFile) {
        this.indexArticle(sourceFile.projectId, article.articleId);
      }
    }
    for (const plan of state.issuePlans.values()) {
      this.indexIssuePlan(plan.projectId, plan.planId);
    }
    for (const composition of state.issueCompositions.values()) {
      this.indexIssueComposition(composition.projectId, composition.compositionId);
    }
  }
}

export interface RepositoryReadContext {
  projects: Map<string, ProjectRecord>;
  files: Map<string, UploadedFileRecord>;
  idmlReports: Map<string, IdmlInspectionReport>;
  articles: Map<string, StructuredArticle>;
  issuePlans: Map<string, VersionedIssuePlan>;
  issueCompositions: Map<string, IssueCompositionRecord>;
  designProfiles: Map<string, DesignProfile>;
  designDnaStates: Map<string, PersistedProjectDesignDnaState>;
  indexes: ProjectIndexRegistry;
  getDerivedArchetypes: (report: IdmlInspectionReport) => LayoutArchetype[];
  listIssueCompositions: (projectId: string) => IssueCompositionRecord[];
}

export function buildWorkspaceSnapshot(
  ctx: RepositoryReadContext,
  projectId: string
): ProjectWorkspaceSnapshot | null {
  const project = ctx.projects.get(projectId);
  if (!project) return null;

  const files: UploadedFileRecord[] = [];
  for (const fileId of ctx.indexes.fileIds.get(projectId) ?? []) {
    const file = ctx.files.get(fileId);
    if (file) files.push(file);
  }

  const idmlReports: Record<string, IdmlInspectionReport> = {};
  for (const fileId of ctx.indexes.idmlFileIds.get(projectId) ?? []) {
    const rep = ctx.idmlReports.get(fileId);
    if (rep) idmlReports[fileId] = rep;
  }

  const articles: StructuredArticle[] = [];
  for (const articleId of ctx.indexes.articleIds.get(projectId) ?? []) {
    const article = ctx.articles.get(articleId);
    if (article) articles.push(article);
  }

  const issuePlans: VersionedIssuePlan[] = [];
  for (const planId of ctx.indexes.issuePlanIds.get(projectId) ?? []) {
    const plan = ctx.issuePlans.get(planId);
    if (plan) issuePlans.push(plan);
  }

  const issueCompositions = ctx.listIssueCompositions(projectId);
  const designProfile = ctx.designProfiles.get(projectId);
  if (!designProfile) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
  }

  const persistedDesignDna = ctx.designDnaStates.get(projectId);
  const workspaceDesignProfile: DesignProfile = persistedDesignDna
    ? designProfile
    : {
        ...designProfile,
        archetypes: [
          ...designProfile.archetypes,
          ...Object.values(idmlReports).flatMap((report) => ctx.getDerivedArchetypes(report)),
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

export function buildBoundedWorkspaceSnapshot(
  ctx: RepositoryReadContext,
  projectId: string,
  maxBytes = SNAPSHOT_MAX_RESPONSE_BYTES
): { snapshot: ProjectWorkspaceSnapshot; json: string; byteLength: number } | null {
  const project = ctx.projects.get(projectId);
  if (!project) return null;

  const designProfile = ctx.designProfiles.get(projectId);
  if (!designProfile) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
  }

  const emptyShell: ProjectWorkspaceSnapshot = {
    project,
    files: [],
    idmlReports: {},
    articles: [],
    issuePlans: [],
    issueCompositions: [],
    designProfile: { ...designProfile, archetypes: [] },
    archetypes: [],
  };
  let estimatedBytes = Buffer.byteLength(JSON.stringify(emptyShell), 'utf8');
  const assertWithinCap = (delta: number) => {
    estimatedBytes += delta;
    if (estimatedBytes > maxBytes) {
      throw new PaginationError(
        'SNAPSHOT_RESPONSE_LIMIT_EXCEEDED',
        413,
        `Tam çalışma alanı anlık görüntüsü ${maxBytes} bayt sınırını aşıyor; sayfalı /summary ve detay uç noktalarını kullanın.`,
        { maxBytes }
      );
    }
  };

  const files: UploadedFileRecord[] = [];
  for (const fileId of ctx.indexes.fileIds.get(projectId) ?? []) {
    const file = ctx.files.get(fileId);
    if (!file) continue;
    assertWithinCap(Buffer.byteLength(JSON.stringify(file), 'utf8') + (files.length > 0 ? 1 : 0));
    files.push(file);
  }

  const idmlReports: Record<string, IdmlInspectionReport> = {};
  let idmlEntryCount = 0;
  const derivedArchetypes: LayoutArchetype[] = [];
  for (const fileId of ctx.indexes.idmlFileIds.get(projectId) ?? []) {
    const rep = ctx.idmlReports.get(fileId);
    if (!rep) continue;
    const entryBytes =
      Buffer.byteLength(JSON.stringify(fileId), 'utf8') +
      1 +
      Buffer.byteLength(JSON.stringify(rep), 'utf8') +
      (idmlEntryCount > 0 ? 1 : 0);
    assertWithinCap(entryBytes);
    idmlReports[fileId] = rep;
    idmlEntryCount++;
    derivedArchetypes.push(...ctx.getDerivedArchetypes(rep));
  }

  const articles: StructuredArticle[] = [];
  for (const articleId of ctx.indexes.articleIds.get(projectId) ?? []) {
    const article = ctx.articles.get(articleId);
    if (!article) continue;
    assertWithinCap(Buffer.byteLength(JSON.stringify(article), 'utf8') + (articles.length > 0 ? 1 : 0));
    articles.push(article);
  }

  const issuePlans: VersionedIssuePlan[] = [];
  for (const planId of ctx.indexes.issuePlanIds.get(projectId) ?? []) {
    const plan = ctx.issuePlans.get(planId);
    if (!plan) continue;
    assertWithinCap(Buffer.byteLength(JSON.stringify(plan), 'utf8') + (issuePlans.length > 0 ? 1 : 0));
    issuePlans.push(plan);
  }

  const issueCompositions: IssueCompositionRecord[] = [];
  for (const compositionId of ctx.indexes.issueCompositionIds.get(projectId) ?? []) {
    const record = ctx.issueCompositions.get(compositionId);
    if (!record) continue;
    assertWithinCap(Buffer.byteLength(JSON.stringify(record), 'utf8') + (issueCompositions.length > 0 ? 1 : 0));
    issueCompositions.push(record);
  }

  const persistedDesignDna = ctx.designDnaStates.get(projectId);
  const allArchetypes = persistedDesignDna
    ? [...designProfile.archetypes]
    : [...designProfile.archetypes, ...derivedArchetypes];
  for (let i = 0; i < allArchetypes.length; i++) {
    assertWithinCap((Buffer.byteLength(JSON.stringify(allArchetypes[i]), 'utf8') + (i > 0 ? 1 : 0)) * 2);
  }

  const designDna = persistedDesignDna ? buildProjectDesignDnaSummary(persistedDesignDna) : undefined;
  if (designDna) {
    assertWithinCap(Buffer.byteLength(JSON.stringify({ designDna }), 'utf8'));
  }

  const workspaceDesignProfile: DesignProfile = persistedDesignDna
    ? designProfile
    : {
        ...designProfile,
        archetypes: allArchetypes,
      };

  const snapshot: ProjectWorkspaceSnapshot = {
    project,
    files,
    idmlReports,
    articles,
    issuePlans,
    issueCompositions,
    designProfile: workspaceDesignProfile,
    archetypes: allArchetypes,
    ...(designDna ? { designDna } : {}),
  };

  const json = JSON.stringify(snapshot);
  const byteLength = Buffer.byteLength(json, 'utf8');
  if (byteLength > maxBytes) {
    throw new PaginationError(
      'SNAPSHOT_RESPONSE_LIMIT_EXCEEDED',
      413,
      `Tam çalışma alanı anlık görüntüsü ${maxBytes} bayt sınırını aşıyor; sayfalı /summary ve detay uç noktalarını kullanın.`,
      { maxBytes, byteLength }
    );
  }
  return { snapshot, json, byteLength };
}

export function buildWorkspaceSummaryPage(
  ctx: RepositoryReadContext,
  projectId: string,
  options: { cursor?: string; limit?: string | number; maxBytes?: string | number } = {}
): (WorkspaceSummary & { designDna?: ProjectDesignDnaSummary }) | null {
  const project = ctx.projects.get(projectId);
  if (!project) return null;

  const designProfile = ctx.designProfiles.get(projectId);
  if (!designProfile) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
  }

  const revision = ctx.indexes.getRevision(projectId);
  const bounds = resolvePaginationBounds(options, SUMMARY_MAX_RECORDS, SUMMARY_MAX_BYTES);
  const summaryKeys = [
    'files',
    'idmlReports',
    'articles',
    'issuePlans',
    'issueCompositions',
    'archetypes',
  ] as const;

  const offsets = decodeAndValidatePaginationCursor(options.cursor, {
    projectId,
    currentRevision: revision,
    resource: 'summary',
    allowedKeys: summaryKeys,
  });

  const fileIdList = ctx.indexes.fileIds.get(projectId) ?? [];
  const idmlFileIdList = ctx.indexes.idmlFileIds.get(projectId) ?? [];
  const articleIdList = ctx.indexes.articleIds.get(projectId) ?? [];
  const issuePlanIdList = ctx.indexes.issuePlanIds.get(projectId) ?? [];
  const issueCompositionIdList = ctx.indexes.issueCompositionIds.get(projectId) ?? [];

  const persistedDesignDna = ctx.designDnaStates.get(projectId);
  const designDna = !options.cursor && persistedDesignDna
    ? buildProjectDesignDnaSummary(persistedDesignDna)
    : undefined;

  const allArchetypes: LayoutArchetype[] = [...designProfile.archetypes];
  if (!persistedDesignDna) {
    for (const fileId of idmlFileIdList) {
      const rep = ctx.idmlReports.get(fileId);
      if (rep) {
        allArchetypes.push(...ctx.getDerivedArchetypes(rep));
      }
    }
  }

  const totals = {
    files: fileIdList.length,
    idmlReports: idmlFileIdList.length,
    articles: articleIdList.length,
    issuePlans: issuePlanIdList.length,
    issueCompositions: issueCompositionIdList.length,
    archetypes: allArchetypes.length,
  };

  const worstCaseCursor = encodePaginationCursor({
    v: 1,
    projectId,
    revision,
    resource: 'summary',
    offsets: totals,
  });
  const baseEnvelope: WorkspaceSummary & { designDna?: ProjectDesignDnaSummary } = {
    project,
    files: [],
    idmlReports: {},
    articles: [],
    issuePlans: [],
    issueCompositions: [],
    designProfile: {
      ...designProfile,
      archetypes: [],
    },
    ...(designDna ? { designDna } : {}),
    pagination: {
      projectRevision: revision,
      hasMore: true,
      nextCursor: worstCaseCursor,
      returnedRecords: bounds.maxRecords,
      maxRecords: bounds.maxRecords,
      maxBytes: bounds.maxBytes,
      totals,
    },
  };

  let usedBytes = Buffer.byteLength(JSON.stringify(baseEnvelope), 'utf8');
  let returnedRecords = 0;
  let stopped = false;

  const nextOffsets: Record<string, number> = { ...offsets };
  const files: NormalizedUploadedFileRecord[] = [];
  const idmlReports: Record<string, IdmlInspectionReportSummary> = {};
  const articles: ArticleSummary[] = [];
  const issuePlans: VersionedIssuePlan[] = [];
  const issueCompositions: IssueCompositionRecord[] = [];
  const archetypes: LayoutArchetype[] = [];

  const tryAcceptBytes = (deltaBytes: number, collection: string): boolean => {
    if (returnedRecords + 1 > bounds.maxRecords) {
      stopped = true;
      return false;
    }
    if (usedBytes + deltaBytes > bounds.maxBytes) {
      if (returnedRecords === 0) {
        throw new PaginationError(
          'SINGLE_RECORD_EXCEEDS_BYTE_CEILING',
          413,
          `Tek bir ${collection} kaydı belirtilen ${bounds.maxBytes} bayt sınırını aşıyor.`,
          { collection, requiredBytes: usedBytes + deltaBytes, maxBytes: bounds.maxBytes }
        );
      }
      stopped = true;
      return false;
    }
    usedBytes += deltaBytes;
    returnedRecords++;
    return true;
  };

  for (let i = nextOffsets.files; !stopped && i < fileIdList.length; i++) {
    const file = ctx.files.get(fileIdList[i]!);
    if (!file) {
      nextOffsets.files = i + 1;
      continue;
    }
    const normalizedFile: NormalizedUploadedFileRecord = {
      ...file,
      proofKind: normalizeUploadedFileProofKind(file.proofKind),
    };
    const delta = Buffer.byteLength(JSON.stringify(normalizedFile), 'utf8') + (files.length > 0 ? 1 : 0);
    if (!tryAcceptBytes(delta, 'files')) break;
    files.push(normalizedFile);
    nextOffsets.files = i + 1;
  }

  let idmlAddedCount = 0;
  for (let i = nextOffsets.idmlReports; !stopped && i < idmlFileIdList.length; i++) {
    const fileId = idmlFileIdList[i]!;
    const rep = ctx.idmlReports.get(fileId);
    if (!rep) {
      nextOffsets.idmlReports = i + 1;
      continue;
    }
    const summarized = summarizeIdmlInspectionReport(rep);
    const delta =
      Buffer.byteLength(JSON.stringify(fileId), 'utf8') +
      1 +
      Buffer.byteLength(JSON.stringify(summarized), 'utf8') +
      (idmlAddedCount > 0 ? 1 : 0);
    if (!tryAcceptBytes(delta, 'idmlReports')) break;
    idmlReports[fileId] = summarized;
    idmlAddedCount++;
    nextOffsets.idmlReports = i + 1;
  }

  for (let i = nextOffsets.articles; !stopped && i < articleIdList.length; i++) {
    const article = ctx.articles.get(articleIdList[i]!);
    if (!article) {
      nextOffsets.articles = i + 1;
      continue;
    }
    const summarized = summarizeStructuredArticle(article);
    const delta = Buffer.byteLength(JSON.stringify(summarized), 'utf8') + (articles.length > 0 ? 1 : 0);
    if (!tryAcceptBytes(delta, 'articles')) break;
    articles.push(summarized);
    nextOffsets.articles = i + 1;
  }

  for (let i = nextOffsets.issuePlans; !stopped && i < issuePlanIdList.length; i++) {
    const plan = ctx.issuePlans.get(issuePlanIdList[i]!);
    if (!plan) {
      nextOffsets.issuePlans = i + 1;
      continue;
    }
    const delta = Buffer.byteLength(JSON.stringify(plan), 'utf8') + (issuePlans.length > 0 ? 1 : 0);
    if (!tryAcceptBytes(delta, 'issuePlans')) break;
    issuePlans.push(plan);
    nextOffsets.issuePlans = i + 1;
  }

  for (let i = nextOffsets.issueCompositions; !stopped && i < issueCompositionIdList.length; i++) {
    const comp = ctx.issueCompositions.get(issueCompositionIdList[i]!);
    if (!comp) {
      nextOffsets.issueCompositions = i + 1;
      continue;
    }
    const delta = Buffer.byteLength(JSON.stringify(comp), 'utf8') + (issueCompositions.length > 0 ? 1 : 0);
    if (!tryAcceptBytes(delta, 'issueCompositions')) break;
    issueCompositions.push(comp);
    nextOffsets.issueCompositions = i + 1;
  }

  for (let i = nextOffsets.archetypes; !stopped && i < allArchetypes.length; i++) {
    const archetype = allArchetypes[i]!;
    const delta = Buffer.byteLength(JSON.stringify(archetype), 'utf8') + (archetypes.length > 0 ? 1 : 0);
    if (!tryAcceptBytes(delta, 'archetypes')) break;
    archetypes.push(archetype);
    nextOffsets.archetypes = i + 1;
  }

  const hasMore =
    nextOffsets.files < totals.files ||
    nextOffsets.idmlReports < totals.idmlReports ||
    nextOffsets.articles < totals.articles ||
    nextOffsets.issuePlans < totals.issuePlans ||
    nextOffsets.issueCompositions < totals.issueCompositions ||
    nextOffsets.archetypes < totals.archetypes;

  const pagination: PaginationMeta = {
    projectRevision: revision,
    hasMore,
    nextCursor: hasMore
      ? encodePaginationCursor({
          v: 1,
          projectId,
          revision,
          resource: 'summary',
          offsets: nextOffsets,
        })
      : null,
    returnedRecords,
    maxRecords: bounds.maxRecords,
    maxBytes: bounds.maxBytes,
    totals,
  };

  return {
    project,
    files,
    idmlReports,
    articles,
    issuePlans,
    issueCompositions,
    designProfile: {
      ...designProfile,
      archetypes,
    },
    ...(designDna ? { designDna } : {}),
    pagination,
  };
}

export function buildProjectArticlePage(
  article: StructuredArticle,
  projectId: string,
  revision: string,
  options: { cursor?: string; limit?: string | number; maxBytes?: string | number } = {}
): PaginatedArticleDetail {
  const bounds = resolvePaginationBounds(options, ARTICLE_DETAIL_MAX_RECORDS, DETAIL_MAX_BYTES);
  const resource = `article:${article.articleId}`;
  const offsets = decodeAndValidatePaginationCursor(options.cursor, {
    projectId,
    currentRevision: revision,
    resource,
    allowedKeys: ['segments'],
  });

  const totals = { segments: article.segments.length };
  const worstCaseCursor = encodePaginationCursor({
    v: 1,
    projectId,
    revision,
    resource,
    offsets: totals,
  });

  const baseEnvelope: PaginatedArticleDetail = {
    ...article,
    segments: [],
    pagination: {
      projectRevision: revision,
      hasMore: true,
      nextCursor: worstCaseCursor,
      returnedRecords: bounds.maxRecords,
      maxRecords: bounds.maxRecords,
      maxBytes: bounds.maxBytes,
      totals,
    },
  };

  let usedBytes = Buffer.byteLength(JSON.stringify(baseEnvelope), 'utf8');
  let returnedRecords = 0;
  const segments: StructuredArticle['segments'] = [];
  let nextOffset = offsets.segments;

  for (let i = offsets.segments; i < article.segments.length; i++) {
    if (returnedRecords + 1 > bounds.maxRecords) break;
    const seg = article.segments[i]!;
    const delta = Buffer.byteLength(JSON.stringify(seg), 'utf8') + (segments.length > 0 ? 1 : 0);
    if (usedBytes + delta > bounds.maxBytes) {
      if (returnedRecords === 0) {
        throw new PaginationError(
          'SINGLE_RECORD_EXCEEDS_BYTE_CEILING',
          413,
          `Tek bir makale bloğu (${seg.sourceBlockId}) belirtilen ${bounds.maxBytes} bayt sınırını aşıyor.`,
          { sourceBlockId: seg.sourceBlockId, requiredBytes: usedBytes + delta, maxBytes: bounds.maxBytes }
        );
      }
      break;
    }
    usedBytes += delta;
    returnedRecords++;
    segments.push(seg);
    nextOffset = i + 1;
  }

  const hasMore = nextOffset < totals.segments;
  return {
    ...article,
    segments,
    pagination: {
      projectRevision: revision,
      hasMore,
      nextCursor: hasMore
        ? encodePaginationCursor({
            v: 1,
            projectId,
            revision,
            resource,
            offsets: { segments: nextOffset },
          })
        : null,
      returnedRecords,
      maxRecords: bounds.maxRecords,
      maxBytes: bounds.maxBytes,
      totals,
    },
  };
}

export function buildProjectIdmlReportPage(
  report: IdmlInspectionReport,
  projectId: string,
  revision: string,
  options: { cursor?: string; limit?: string | number; maxBytes?: string | number } = {}
): PaginatedIdmlInspectionReport {
  const bounds = resolvePaginationBounds(options, IDML_DETAIL_MAX_RECORDS, DETAIL_MAX_BYTES);
  const resource = `idml:${report.fileId}`;
  const detailKeys = ['spreads', 'stories', 'textFrames', 'imageFrames', 'zipManifest'] as const;
  const offsets = decodeAndValidatePaginationCursor(options.cursor, {
    projectId,
    currentRevision: revision,
    resource,
    allowedKeys: detailKeys,
  });

  const totals = {
    spreads: report.spreads.length,
    stories: report.stories.length,
    textFrames: report.textFrames.length,
    imageFrames: report.imageFrames.length,
    zipManifest: report.zipManifest.length,
  };

  const worstCaseCursor = encodePaginationCursor({
    v: 1,
    projectId,
    revision,
    resource,
    offsets: totals,
  });

  const baseEnvelope: PaginatedIdmlInspectionReport = {
    ...report,
    spreads: [],
    stories: [],
    textFrames: [],
    imageFrames: [],
    zipManifest: [],
    pagination: {
      projectRevision: revision,
      hasMore: true,
      nextCursor: worstCaseCursor,
      returnedRecords: bounds.maxRecords,
      maxRecords: bounds.maxRecords,
      maxBytes: bounds.maxBytes,
      totals,
    },
  };

  let usedBytes = Buffer.byteLength(JSON.stringify(baseEnvelope), 'utf8');
  let returnedRecords = 0;
  let stopped = false;
  const nextOffsets: Record<string, number> = { ...offsets };

  const spreads: IdmlInspectionReport['spreads'] = [];
  const stories: IdmlInspectionReport['stories'] = [];
  const textFrames: IdmlInspectionReport['textFrames'] = [];
  const imageFrames: IdmlInspectionReport['imageFrames'] = [];
  const zipManifest: IdmlInspectionReport['zipManifest'] = [];

  const appendFrom = <T>(
    collectionKey: (typeof detailKeys)[number],
    source: readonly T[],
    target: T[]
  ) => {
    for (let i = nextOffsets[collectionKey]!; !stopped && i < source.length; i++) {
      if (returnedRecords + 1 > bounds.maxRecords) {
        stopped = true;
        break;
      }
      const item = source[i]!;
      const delta = Buffer.byteLength(JSON.stringify(item), 'utf8') + (target.length > 0 ? 1 : 0);
      if (usedBytes + delta > bounds.maxBytes) {
        if (returnedRecords === 0) {
          throw new PaginationError(
            'SINGLE_RECORD_EXCEEDS_BYTE_CEILING',
            413,
            `Tek bir IDML ${collectionKey} kaydı belirtilen ${bounds.maxBytes} bayt sınırını aşıyor.`,
            { collection: collectionKey, requiredBytes: usedBytes + delta, maxBytes: bounds.maxBytes }
          );
        }
        stopped = true;
        break;
      }
      usedBytes += delta;
      returnedRecords++;
      target.push(item);
      nextOffsets[collectionKey] = i + 1;
    }
  };

  appendFrom('spreads', report.spreads, spreads);
  appendFrom('stories', report.stories, stories);
  appendFrom('textFrames', report.textFrames, textFrames);
  appendFrom('imageFrames', report.imageFrames, imageFrames);
  appendFrom('zipManifest', report.zipManifest, zipManifest);

  const hasMore =
    nextOffsets.spreads! < totals.spreads ||
    nextOffsets.stories! < totals.stories ||
    nextOffsets.textFrames! < totals.textFrames ||
    nextOffsets.imageFrames! < totals.imageFrames ||
    nextOffsets.zipManifest! < totals.zipManifest;

  return {
    ...report,
    spreads,
    stories,
    textFrames,
    imageFrames,
    zipManifest,
    pagination: {
      projectRevision: revision,
      hasMore,
      nextCursor: hasMore
        ? encodePaginationCursor({
            v: 1,
            projectId,
            revision,
            resource,
            offsets: nextOffsets,
          })
        : null,
      returnedRecords,
      maxRecords: bounds.maxRecords,
      maxBytes: bounds.maxBytes,
      totals,
    },
  };
}

export function buildProjectOverview(
  ctx: RepositoryReadContext,
  projectId: string
): {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  issuePlans: VersionedIssuePlan[];
  counts: { idmlReports: number; articles: number; compositions: number };
} | null {
  const project = ctx.projects.get(projectId);
  if (!project) return null;
  const files: UploadedFileRecord[] = [];
  for (const fileId of ctx.indexes.fileIds.get(projectId) ?? []) {
    const file = ctx.files.get(fileId);
    if (file) files.push(file);
  }
  const issuePlans: VersionedIssuePlan[] = [];
  for (const planId of ctx.indexes.issuePlanIds.get(projectId) ?? []) {
    const plan = ctx.issuePlans.get(planId);
    if (plan) issuePlans.push(plan);
  }
  return {
    project,
    files,
    issuePlans,
    counts: {
      idmlReports: (ctx.indexes.idmlFileIds.get(projectId) ?? []).length,
      articles: (ctx.indexes.articleIds.get(projectId) ?? []).length,
      compositions: (ctx.indexes.issueCompositionIds.get(projectId) ?? []).length,
    },
  };
}
