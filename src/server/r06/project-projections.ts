import {
  DesignProfile,
  IdmlInspectionReport,
  IssueCompositionRecord,
  LayoutArchetype,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../../packages/contracts/src/index.ts';
import { deriveArchetypesFromIdml } from '../../../packages/issue-planner/src/index.ts';
import {
  auditTurkishTypography,
  detectUnicodeScriptsAndDirection,
  type ScriptDirectionalityReport,
  type TurkishTypographyAuditReport,
} from '../../../packages/issue-planner/src/server-guards.ts';
import {
  PersistedProjectDesignDnaState,
  ProjectDesignDnaSummary,
  buildProjectDesignDnaSummary,
} from '../design-dna-state.ts';

export interface ArticleTypographyDirectionAudit {
  articleId: string;
  sourceFileId: string;
  sourceSha256: string;
  turkishTypography: TurkishTypographyAuditReport;
  scriptDirectionality: ScriptDirectionalityReport;
  proseUnchanged: true;
  nativeHyphenationVerified: false;
  nativeLayoutVerified: false;
}

export interface ProjectWorkspaceSnapshot {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  articleTypographyAudits?: Record<string, ArticleTypographyDirectionAudit>;
  issuePlans: VersionedIssuePlan[];
  issueCompositions: IssueCompositionRecord[];
  designProfile: DesignProfile;
  archetypes: LayoutArchetype[];
  designDna?: ProjectDesignDnaSummary;
}

export interface ProjectOverviewCounts {
  files: number;
  idmlFiles: number;
  docxFiles: number;
  pdfFiles: number;
  idmlReports: number;
  articles: number;
  issuePlans: number;
  issueCompositions: number;
}

export interface ProjectOverviewResponse {
  project: ProjectRecord;
  projectRevision: number;
  counts: ProjectOverviewCounts;
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummary;
}

export type StructuredArticleSummary = Omit<StructuredArticle, 'segments'> & {
  segmentCount: number;
};

export type IdmlInspectionReportSummary = Omit<
  IdmlInspectionReport,
  'spreads' | 'textFrames' | 'imageFrames' | 'stories' | 'styles' | 'zipManifest' | 'findings'
> & {
  findingsCount: number;
};

export interface PaginatedPageResult<T> {
  items: T[];
  total: number;
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
  projectRevision: number;
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 100;

export class PaginationValidationError extends Error {
  readonly code: 'INVALID_PAGE_LIMIT' | 'INVALID_CURSOR' | 'INVALID_FIELDS';

  constructor(code: 'INVALID_PAGE_LIMIT' | 'INVALID_CURSOR' | 'INVALID_FIELDS', message: string) {
    super(message);
    this.name = 'PaginationValidationError';
    this.code = code;
  }
}

export function encodePageCursor(afterId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, afterId }), 'utf8').toString('base64url');
}

export function decodePageCursor(rawCursor: string): string {
  if (!rawCursor || rawCursor.length > 512) {
    throw new PaginationValidationError('INVALID_CURSOR', 'Geçersiz sayfalama imleci (cursor).');
  }
  try {
    const decoded = Buffer.from(rawCursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(decoded) as { v?: unknown; afterId?: unknown };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.v !== 1 ||
      typeof parsed.afterId !== 'string' ||
      parsed.afterId.length === 0
    ) {
      throw new Error('MALFORMED_CURSOR');
    }
    return parsed.afterId;
  } catch {
    throw new PaginationValidationError('INVALID_CURSOR', 'Geçersiz sayfalama imleci (cursor).');
  }
}

export function normalizePageLimit(rawLimit?: number): number {
  if (rawLimit === undefined) return DEFAULT_PAGE_LIMIT;
  if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_PAGE_LIMIT) {
    throw new PaginationValidationError(
      'INVALID_PAGE_LIMIT',
      `Sayfa boyutu (limit) 1 ile ${MAX_PAGE_LIMIT} arasında bir tam sayı olmalıdır.`
    );
  }
  return rawLimit;
}

export function toStructuredArticleSummary(article: StructuredArticle): StructuredArticleSummary {
  const { segments, ...rest } = article;
  return {
    ...rest,
    segmentCount: segments.length,
  };
}

export function toIdmlInspectionReportSummary(report: IdmlInspectionReport): IdmlInspectionReportSummary {
  const {
    spreads: _spreads,
    textFrames: _textFrames,
    imageFrames: _imageFrames,
    stories: _stories,
    styles: _styles,
    zipManifest: _zipManifest,
    findings,
    ...rest
  } = report;
  return {
    ...rest,
    findingsCount: findings.length,
  };
}

export interface DerivedArchetypeCacheEntry {
  sha256: string;
  archetypes: LayoutArchetype[];
}

export interface ProjectProjectionState {
  readonly projects: ReadonlyMap<string, ProjectRecord>;
  readonly files: ReadonlyMap<string, UploadedFileRecord>;
  readonly idmlReports: ReadonlyMap<string, IdmlInspectionReport>;
  readonly articles: ReadonlyMap<string, StructuredArticle>;
  readonly issuePlans: ReadonlyMap<string, VersionedIssuePlan>;
  readonly designProfiles: ReadonlyMap<string, DesignProfile>;
  readonly issueCompositions: ReadonlyMap<string, IssueCompositionRecord>;
  readonly designDnaStates: ReadonlyMap<string, PersistedProjectDesignDnaState>;
  readonly derivedArchetypeCache: Map<string, DerivedArchetypeCacheEntry>;
  readonly articleTypographyAudits: Map<string, ArticleTypographyDirectionAudit>;
}

export function computeArticleTypographyAudit(
  article: StructuredArticle,
): ArticleTypographyDirectionAudit {
  const proseText = article.segments.map((segment) => segment.text).join('\n');
  return {
    articleId: article.articleId,
    sourceFileId: article.sourceFileId,
    sourceSha256: article.sourceSha256,
    turkishTypography: auditTurkishTypography(proseText),
    scriptDirectionality: detectUnicodeScriptsAndDirection(proseText),
    proseUnchanged: true,
    nativeHyphenationVerified: false,
    nativeLayoutVerified: false,
  };
}

export function getArticleTypographyAuditFromCache(
  cache: Map<string, ArticleTypographyDirectionAudit>,
  article: StructuredArticle,
): ArticleTypographyDirectionAudit {
  const cached = cache.get(article.articleId);
  if (cached && cached.sourceSha256 === article.sourceSha256) {
    return cached;
  }
  const computed = computeArticleTypographyAudit(article);
  cache.set(article.articleId, computed);
  return computed;
}

export function getDerivedArchetypesForReport(
  cache: Map<string, DerivedArchetypeCacheEntry>,
  report: IdmlInspectionReport,
): LayoutArchetype[] {
  const cached = cache.get(report.fileId);
  if (cached && cached.sha256 === report.sha256) {
    return cached.archetypes;
  }
  const archetypes = deriveArchetypesFromIdml(report);
  cache.set(report.fileId, { sha256: report.sha256, archetypes });
  return archetypes;
}

export function getProjectArchetypesProjection(
  state: ProjectProjectionState,
  projectId: string,
): LayoutArchetype[] {
  const designProfile = state.designProfiles.get(projectId);
  if (!designProfile) return [];
  if (state.designDnaStates.has(projectId)) {
    return designProfile.archetypes;
  }
  const derived: LayoutArchetype[] = [];
  for (const file of state.files.values()) {
    if (file.projectId !== projectId) continue;
    const report = state.idmlReports.get(file.fileId);
    if (report) {
      derived.push(...getDerivedArchetypesForReport(state.derivedArchetypeCache, report));
    }
  }
  return [...designProfile.archetypes, ...derived];
}

export function getProjectOverviewProjection(
  state: ProjectProjectionState,
  projectId: string,
): {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  issuePlans: VersionedIssuePlan[];
  counts: { idmlReports: number; articles: number; compositions: number };
} | null {
  const project = state.projects.get(projectId);
  if (!project) return null;
  const files: UploadedFileRecord[] = [];
  const fileIds = new Set<string>();
  let idmlReports = 0;
  for (const file of state.files.values()) {
    if (file.projectId !== projectId) continue;
    files.push(file);
    fileIds.add(file.fileId);
    if (state.idmlReports.has(file.fileId)) idmlReports++;
  }
  let articles = 0;
  for (const article of state.articles.values()) {
    if (fileIds.has(article.sourceFileId)) articles++;
  }
  const issuePlans = Array.from(state.issuePlans.values()).filter((p) => p.projectId === projectId);
  let compositions = 0;
  for (const record of state.issueCompositions.values()) {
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
export function getProjectMetadataSummaryProjection(
  state: Pick<ProjectProjectionState, 'projects' | 'files' | 'issuePlans'>,
  initialized: boolean,
  projectId: string,
) {
  if (!initialized) return null;
  const project = state.projects.get(projectId);
  if (!project) return null;
  let fileCount = 0;
  let issuePlanCount = 0;
  for (const file of state.files.values()) if (file.projectId === projectId) fileCount++;
  for (const plan of state.issuePlans.values()) if (plan.projectId === projectId) issuePlanCount++;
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

export function getProjectWorkspaceSnapshotProjection(
  state: ProjectProjectionState,
  projectId: string,
  issueCompositions: IssueCompositionRecord[],
): ProjectWorkspaceSnapshot | null {
  const project = state.projects.get(projectId);
  if (!project) return null;

  const files = Array.from(state.files.values()).filter((f) => f.projectId === projectId);
  const idmlReports: Record<string, IdmlInspectionReport> = {};
  for (const f of files) {
    const rep = state.idmlReports.get(f.fileId);
    if (rep) idmlReports[f.fileId] = rep;
  }

  const fileIds = new Set(files.map((f) => f.fileId));
  const articles = Array.from(state.articles.values()).filter((a) =>
    fileIds.has(a.sourceFileId),
  );
  const articleTypographyAudits: Record<string, ArticleTypographyDirectionAudit> = {};
  for (const article of articles) {
    articleTypographyAudits[article.articleId] = getArticleTypographyAuditFromCache(
      state.articleTypographyAudits,
      article,
    );
  }
  const issuePlans = Array.from(state.issuePlans.values()).filter(
    (p) => p.projectId === projectId,
  );
  const designProfile = state.designProfiles.get(projectId);
  if (!designProfile) {
    throw new Error(`TASARIM_PROFILI_BULUNAMADI: "${projectId}" projesi için profil kaydı mevcut değil.`);
  }

  const persistedDesignDna = state.designDnaStates.get(projectId);
  const workspaceDesignProfile: DesignProfile = persistedDesignDna
    ? designProfile
    : {
        ...designProfile,
        archetypes: [
          ...designProfile.archetypes,
          ...Object.values(idmlReports).flatMap((report) =>
            getDerivedArchetypesForReport(state.derivedArchetypeCache, report),
          ),
        ],
      };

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

export function getProjectValidationContextProjection(
  snap: ProjectWorkspaceSnapshot | null,
  projectId: string,
) {
  if (!snap) {
    throw new Error(`PROJE_BULUNAMADI: "${projectId}"`);
  }
  return {
    knownArticleIds: new Set(snap.articles.map((a) => a.articleId)),
    knownArchetypeIds: new Set(snap.archetypes.map((a) => a.archetypeId)),
    inspectedIdmlByFileId: new Map(Object.entries(snap.idmlReports)),
  };
}
