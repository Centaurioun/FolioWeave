import type {
  DesignProfile,
  IdmlInspectionReport,
  IssueCompositionRecord,
  ProjectRecord,
  StructuredArticle,
  UploadedFileRecord,
  VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import type {
  IdmlInspectionReportSummaryDto,
  PaginatedResponseDto,
  ProjectDesignDnaSummaryDto,
  ProjectOverviewCountsDto,
  ProjectOverviewDto,
  StructuredArticleSummaryDto,
  WorkspaceSnapshot,
} from './api.ts';

export interface PaginationSliceState {
  loaded: boolean;
  total: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface NormalizedProjectStore {
  projectId: string;
  project: ProjectRecord;
  projectRevision: number;
  counts: ProjectOverviewCountsDto;
  designProfile: DesignProfile;
  designDna?: ProjectDesignDnaSummaryDto;
  filesById: Record<string, UploadedFileRecord>;
  fileOrder: string[];
  filesPage: PaginationSliceState;
  articleSummariesById: Record<string, StructuredArticleSummaryDto>;
  articlesById: Record<string, StructuredArticle>;
  articleOrder: string[];
  articlesPage: PaginationSliceState;
  articlesFullLoaded: boolean;
  idmlReportSummariesById: Record<string, IdmlInspectionReportSummaryDto>;
  idmlReportsById: Record<string, IdmlInspectionReport>;
  idmlReportOrder: string[];
  idmlReportsPage: PaginationSliceState;
  idmlReportsFullLoaded: boolean;
  issuePlansById: Record<string, VersionedIssuePlan>;
  issuePlanOrder: string[];
  issuePlansPage: PaginationSliceState;
  issueCompositionsById: Record<string, IssueCompositionRecord>;
  issueCompositionOrder: string[];
  issueCompositionsPage: PaginationSliceState;
}

export const DEFAULT_CLIENT_PAGE_LIMIT = 50;

function emptyPaginationSlice(total = 0): PaginationSliceState {
  return {
    loaded: false,
    total,
    hasMore: false,
    nextCursor: null,
  };
}

function appendUniqueIds(existing: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set(existing);
  const next = [...existing];
  for (const id of incoming) {
    if (!seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  return next;
}

export function isFullStructuredArticle(
  item: StructuredArticle | StructuredArticleSummaryDto
): item is StructuredArticle {
  return Array.isArray((item as StructuredArticle).segments);
}

export function isFullIdmlInspectionReport(
  item: IdmlInspectionReport | IdmlInspectionReportSummaryDto
): item is IdmlInspectionReport {
  return Array.isArray((item as IdmlInspectionReport).spreads);
}

export function createNormalizedProjectStoreFromOverview(
  overview: ProjectOverviewDto
): NormalizedProjectStore {
  return {
    projectId: overview.project.projectId,
    project: overview.project,
    projectRevision: overview.projectRevision,
    counts: overview.counts,
    designProfile: overview.designProfile,
    ...(overview.designDna ? { designDna: overview.designDna } : {}),
    filesById: {},
    fileOrder: [],
    filesPage: emptyPaginationSlice(overview.counts.files),
    articleSummariesById: {},
    articlesById: {},
    articleOrder: [],
    articlesPage: emptyPaginationSlice(overview.counts.articles),
    articlesFullLoaded: false,
    idmlReportSummariesById: {},
    idmlReportsById: {},
    idmlReportOrder: [],
    idmlReportsPage: emptyPaginationSlice(overview.counts.idmlReports),
    idmlReportsFullLoaded: false,
    issuePlansById: {},
    issuePlanOrder: [],
    issuePlansPage: emptyPaginationSlice(overview.counts.issuePlans),
    issueCompositionsById: {},
    issueCompositionOrder: [],
    issueCompositionsPage: emptyPaginationSlice(overview.counts.issueCompositions),
  };
}

export function applyOverviewToProjectStore(
  current: NormalizedProjectStore | null,
  overview: ProjectOverviewDto
): NormalizedProjectStore {
  if (!current || current.projectId !== overview.project.projectId) {
    return createNormalizedProjectStoreFromOverview(overview);
  }
  return {
    ...current,
    project: overview.project,
    projectRevision: Math.max(current.projectRevision, overview.projectRevision),
    counts: overview.counts,
    designProfile: overview.designProfile,
    designDna: overview.designDna,
  };
}

export function mergeFilesPage(
  store: NormalizedProjectStore,
  page: PaginatedResponseDto<UploadedFileRecord>,
  mode: 'replace' | 'append' = 'replace'
): NormalizedProjectStore {
  const filesById = mode === 'replace' ? {} : { ...store.filesById };
  const incomingIds: string[] = [];
  for (const file of page.items) {
    filesById[file.fileId] = file;
    incomingIds.push(file.fileId);
  }
  const fileOrder =
    mode === 'replace' ? incomingIds : appendUniqueIds(store.fileOrder, incomingIds);
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, page.projectRevision),
    counts: { ...store.counts, files: page.total },
    filesById,
    fileOrder,
    filesPage: {
      loaded: true,
      total: page.total,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    },
  };
}

export function mergeArticlesPage(
  store: NormalizedProjectStore,
  page: PaginatedResponseDto<StructuredArticle | StructuredArticleSummaryDto>,
  mode: 'replace' | 'append' = 'replace',
  fields: 'summary' | 'full' = 'summary'
): NormalizedProjectStore {
  const articleSummariesById = mode === 'replace' ? {} : { ...store.articleSummariesById };
  const articlesById = { ...store.articlesById };
  const incomingIds: string[] = [];
  for (const item of page.items) {
    incomingIds.push(item.articleId);
    if (isFullStructuredArticle(item)) {
      articlesById[item.articleId] = item;
      const { segments, ...rest } = item;
      articleSummariesById[item.articleId] = { ...rest, segmentCount: segments.length };
    } else {
      articleSummariesById[item.articleId] = item;
    }
  }
  const articleOrder =
    mode === 'replace' ? incomingIds : appendUniqueIds(store.articleOrder, incomingIds);
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, page.projectRevision),
    counts: { ...store.counts, articles: page.total },
    articleSummariesById,
    articlesById,
    articleOrder,
    articlesPage: {
      loaded: true,
      total: page.total,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    },
    articlesFullLoaded: store.articlesFullLoaded || fields === 'full',
  };
}

export function hydrateArticleDetail(
  store: NormalizedProjectStore,
  article: StructuredArticle,
  projectRevision?: number
): NormalizedProjectStore {
  const { segments, ...rest } = article;
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, projectRevision ?? store.projectRevision),
    articleSummariesById: {
      ...store.articleSummariesById,
      [article.articleId]: { ...rest, segmentCount: segments.length },
    },
    articlesById: {
      ...store.articlesById,
      [article.articleId]: article,
    },
    articleOrder: appendUniqueIds(store.articleOrder, [article.articleId]),
  };
}

export function mergeIdmlReportsPage(
  store: NormalizedProjectStore,
  page: PaginatedResponseDto<IdmlInspectionReport | IdmlInspectionReportSummaryDto>,
  mode: 'replace' | 'append' = 'replace',
  fields: 'summary' | 'full' = 'summary'
): NormalizedProjectStore {
  const idmlReportSummariesById = mode === 'replace' ? {} : { ...store.idmlReportSummariesById };
  const idmlReportsById = { ...store.idmlReportsById };
  const incomingIds: string[] = [];
  for (const item of page.items) {
    incomingIds.push(item.fileId);
    if (isFullIdmlInspectionReport(item)) {
      idmlReportsById[item.fileId] = item;
      const {
        spreads: _s,
        textFrames: _tf,
        imageFrames: _if,
        stories: _st,
        styles: _sy,
        zipManifest: _zm,
        findings,
        ...rest
      } = item;
      idmlReportSummariesById[item.fileId] = { ...rest, findingsCount: findings.length };
    } else {
      idmlReportSummariesById[item.fileId] = item;
    }
  }
  const idmlReportOrder =
    mode === 'replace' ? incomingIds : appendUniqueIds(store.idmlReportOrder, incomingIds);
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, page.projectRevision),
    counts: { ...store.counts, idmlReports: page.total },
    idmlReportSummariesById,
    idmlReportsById,
    idmlReportOrder,
    idmlReportsPage: {
      loaded: true,
      total: page.total,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    },
    idmlReportsFullLoaded: store.idmlReportsFullLoaded || fields === 'full',
  };
}

export function hydrateIdmlReportDetail(
  store: NormalizedProjectStore,
  report: IdmlInspectionReport,
  projectRevision?: number
): NormalizedProjectStore {
  const {
    spreads: _s,
    textFrames: _tf,
    imageFrames: _if,
    stories: _st,
    styles: _sy,
    zipManifest: _zm,
    findings,
    ...rest
  } = report;
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, projectRevision ?? store.projectRevision),
    idmlReportSummariesById: {
      ...store.idmlReportSummariesById,
      [report.fileId]: { ...rest, findingsCount: findings.length },
    },
    idmlReportsById: {
      ...store.idmlReportsById,
      [report.fileId]: report,
    },
    idmlReportOrder: appendUniqueIds(store.idmlReportOrder, [report.fileId]),
  };
}

export function mergeIssuePlansPage(
  store: NormalizedProjectStore,
  page: PaginatedResponseDto<VersionedIssuePlan>,
  mode: 'replace' | 'append' = 'replace'
): NormalizedProjectStore {
  const issuePlansById = mode === 'replace' ? {} : { ...store.issuePlansById };
  const incomingIds: string[] = [];
  for (const plan of page.items) {
    issuePlansById[plan.planId] = plan;
    incomingIds.push(plan.planId);
  }
  const issuePlanOrder =
    mode === 'replace' ? incomingIds : appendUniqueIds(store.issuePlanOrder, incomingIds);
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, page.projectRevision),
    counts: { ...store.counts, issuePlans: page.total },
    issuePlansById,
    issuePlanOrder,
    issuePlansPage: {
      loaded: true,
      total: page.total,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    },
  };
}

export function mergeCompositionsPage(
  store: NormalizedProjectStore,
  page: PaginatedResponseDto<IssueCompositionRecord>,
  mode: 'replace' | 'append' = 'replace'
): NormalizedProjectStore {
  const issueCompositionsById = mode === 'replace' ? {} : { ...store.issueCompositionsById };
  const incomingIds: string[] = [];
  for (const record of page.items) {
    issueCompositionsById[record.compositionId] = record;
    incomingIds.push(record.compositionId);
  }
  const issueCompositionOrder =
    mode === 'replace' ? incomingIds : appendUniqueIds(store.issueCompositionOrder, incomingIds);
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, page.projectRevision),
    counts: { ...store.counts, issueCompositions: page.total },
    issueCompositionsById,
    issueCompositionOrder,
    issueCompositionsPage: {
      loaded: true,
      total: page.total,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    },
  };
}

export function patchStoreWithIngestedFile(
  store: NormalizedProjectStore,
  delta: {
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    projectRevision?: number;
  }
): NormalizedProjectStore {
  const isNewFile = !store.filesById[delta.file.fileId];
  let next: NormalizedProjectStore = {
    ...store,
    projectRevision: Math.max(store.projectRevision, delta.projectRevision ?? store.projectRevision),
    filesById: { ...store.filesById, [delta.file.fileId]: delta.file },
    fileOrder: appendUniqueIds(store.fileOrder, [delta.file.fileId]),
    counts: {
      ...store.counts,
      files: store.counts.files + (isNewFile ? 1 : 0),
      idmlFiles: store.counts.idmlFiles + (isNewFile && delta.file.kind === 'idml' ? 1 : 0),
      docxFiles: store.counts.docxFiles + (isNewFile && delta.file.kind === 'docx' ? 1 : 0),
      pdfFiles: store.counts.pdfFiles + (isNewFile && delta.file.kind === 'pdf' ? 1 : 0),
    },
    filesPage: {
      ...store.filesPage,
      total: store.filesPage.total + (isNewFile ? 1 : 0),
    },
  };

  if (delta.idmlReport) {
    const isNewReport =
      !store.idmlReportsById[delta.idmlReport.fileId] &&
      !store.idmlReportSummariesById[delta.idmlReport.fileId];
    next = hydrateIdmlReportDetail(next, delta.idmlReport, delta.projectRevision);
    if (isNewReport) {
      next = {
        ...next,
        counts: { ...next.counts, idmlReports: next.counts.idmlReports + 1 },
        idmlReportsPage: { ...next.idmlReportsPage, total: next.idmlReportsPage.total + 1 },
      };
    }
  }

  if (delta.article) {
    const isNewArticle =
      !store.articlesById[delta.article.articleId] &&
      !store.articleSummariesById[delta.article.articleId];
    next = hydrateArticleDetail(next, delta.article, delta.projectRevision);
    if (isNewArticle) {
      next = {
        ...next,
        counts: { ...next.counts, articles: next.counts.articles + 1 },
        articlesPage: { ...next.articlesPage, total: next.articlesPage.total + 1 },
      };
    }
  }

  return next;
}

export function patchStoreWithIssuePlan(
  store: NormalizedProjectStore,
  plan: VersionedIssuePlan,
  projectRevision?: number
): NormalizedProjectStore {
  const isNew = !store.issuePlansById[plan.planId];
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, projectRevision ?? store.projectRevision),
    issuePlansById: { ...store.issuePlansById, [plan.planId]: plan },
    issuePlanOrder: appendUniqueIds(store.issuePlanOrder, [plan.planId]),
    counts: {
      ...store.counts,
      issuePlans: store.counts.issuePlans + (isNew ? 1 : 0),
    },
    issuePlansPage: {
      ...store.issuePlansPage,
      loaded: true,
      total: store.issuePlansPage.total + (isNew ? 1 : 0),
    },
  };
}

export function patchStoreWithComposition(
  store: NormalizedProjectStore,
  composition: IssueCompositionRecord,
  projectRevision?: number
): NormalizedProjectStore {
  const isNew = !store.issueCompositionsById[composition.compositionId];
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, projectRevision ?? store.projectRevision),
    issueCompositionsById: {
      ...store.issueCompositionsById,
      [composition.compositionId]: composition,
    },
    issueCompositionOrder: appendUniqueIds(store.issueCompositionOrder, [composition.compositionId]),
    counts: {
      ...store.counts,
      issueCompositions: store.counts.issueCompositions + (isNew ? 1 : 0),
    },
    issueCompositionsPage: {
      ...store.issueCompositionsPage,
      loaded: true,
      total: store.issueCompositionsPage.total + (isNew ? 1 : 0),
    },
  };
}

export function patchStoreWithDesignDna(
  store: NormalizedProjectStore,
  delta: {
    designProfile?: DesignProfile;
    designDna?: ProjectDesignDnaSummaryDto;
    projectRevision?: number;
  }
): NormalizedProjectStore {
  return {
    ...store,
    projectRevision: Math.max(store.projectRevision, delta.projectRevision ?? store.projectRevision),
    designProfile: delta.designProfile ?? store.designProfile,
    designDna: delta.designDna ?? store.designDna,
  };
}

export function hasRevisionGap(
  previousRevision: number,
  nextRevision: number | undefined,
  expectedStep = 1
): boolean {
  if (nextRevision === undefined) return false;
  return nextRevision > previousRevision + expectedStep || nextRevision < previousRevision;
}

export function projectStoreToWorkspaceSnapshot(
  store: NormalizedProjectStore | null
): WorkspaceSnapshot | null {
  if (!store) return null;
  const files: UploadedFileRecord[] = [];
  for (const fileId of store.fileOrder) {
    const file = store.filesById[fileId];
    if (file) files.push(file);
  }
  const articles: StructuredArticle[] = [];
  for (const articleId of store.articleOrder) {
    const full = store.articlesById[articleId];
    if (full) {
      articles.push(full);
      continue;
    }
    const summary = store.articleSummariesById[articleId];
    if (summary) {
      const { segmentCount: _segmentCount, ...rest } = summary;
      articles.push({ ...rest, segments: [] });
    }
  }
  const issuePlans: VersionedIssuePlan[] = [];
  for (const planId of store.issuePlanOrder) {
    const plan = store.issuePlansById[planId];
    if (plan) issuePlans.push(plan);
  }
  const issueCompositions: IssueCompositionRecord[] = [];
  for (const compositionId of store.issueCompositionOrder) {
    const record = store.issueCompositionsById[compositionId];
    if (record) issueCompositions.push(record);
  }

  return {
    project: store.project,
    files,
    idmlReports: store.idmlReportsById,
    articles,
    issuePlans,
    issueCompositions,
    designProfile: store.designProfile,
    archetypes: store.designProfile.archetypes,
    ...(store.designDna ? { designDna: store.designDna } : {}),
  };
}
