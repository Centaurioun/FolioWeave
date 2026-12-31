import {
  AIArticleProposal,
  AlternativeIssuePlanProposal,
  ArticleSummary,
  BudgetValidationAndOptimizationReport,
  CompiledManuscriptCompositionContract,
  DesignEra,
  DesignProfile,
  EditOperation,
  IdmlInspectionReport,
  IdmlInspectionReportSummary,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraint,
  IssueCompositionRecord,
  IssueCompositionRecordV2,
  IssueCompositionRequest,
  LayoutArchetype,
  PaginatedArticleDetail,
  PaginatedIdmlInspectionReport,
  PlannedArticlePlacement,
  PlannedSectionSummary,
  ProjectRecord,
  ProvenanceRichLayoutArchetype,
  ReviewedSectionTransition,
  StoryContinuationPlanningResult,
  StoryFlowAnalysis,
  StructuredArticle,
  StyleDriftReport,
  SynthesizedDesignRule,
  UploadedFileRecord,
  VersionedIssuePlan,
  WorkspaceSummary as ContractWorkspaceSummary,
} from '../../packages/contracts/src/index.ts';
import { apiFetch } from './local-api-token.ts';

export type {
  ArticleSummary,
  IdmlInspectionReportSummary,
  PaginatedArticleDetail,
  PaginatedIdmlInspectionReport,
};

export interface PaginationQueryOptions {
  cursor?: string;
  limit?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

function buildPaginationQueryString(options?: PaginationQueryOptions): string {
  if (!options) return '';
  const params = new URLSearchParams();
  if (options.cursor) params.set('cursor', options.cursor);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.maxBytes !== undefined) params.set('maxBytes', String(options.maxBytes));
  const query = params.toString();
  return query ? `?${query}` : '';
}

class ApiHttpError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
  }
}

export interface EditorialOverrideTraceDto {
  schemaVersion: string;
  traceId: string;
  requestId: string;
  targetDesignEraId: string;
  selectedDesignEraId: string;
  selectedArchetypeId: string;
  overrideKind: 're-rank-selection' | 'manual-replacement' | 'reject-recommendation';
  actorId: string;
  reason: string;
  recordedAt: string;
  mutatesHistoricalVectors: false;
  originalRecommendation: {
    requestId: string;
    targetDesignEraId: string;
    topArchetypeId: string;
    topRank: number;
    topOverallScore: number;
    topConfidence: number;
    rankedArchetypeIds: string[];
  };
  previousAuditSha256: string | null;
  auditSha256: string;
}

export interface ProjectDesignDnaSummaryDto {
  referenceSets?: Array<{ eraId: string; label: string; hashes: string[] }>;
  stateVersion: number;
  activeEraId: string;
  availableEraIds?: string[];
  eras: DesignEra[];
  driftReports: StyleDriftReport[];
  archetypes: ProvenanceRichLayoutArchetype[];
  rules: SynthesizedDesignRule[];
  overrideTraces: EditorialOverrideTraceDto[];
  chainVerification: { valid: true; count: number } | { valid: false; error: string };
  lastExtractedAt: string | null;
  calibratedNativeMeasurement: false;
  confidenceAvailability: 'uncalibrated';
  offlineProvenanceVerified: boolean;
}

export type WorkspaceSummary = ContractWorkspaceSummary & {
  designDna?: ProjectDesignDnaSummaryDto;
};

export interface HealthResponse {
  status: string;
  phase: string;
  /** Describes project and artifact storage reported by the local server. */
  storageMode: string;
  deploymentScope?: string;
  localPairingEnabled?: boolean;
  agentProposalsEnabled?: boolean;
  automaticLocal?: boolean;
  nativeMutationEnabled?: boolean;
  jobRecoveryDiagnostics?: readonly string[];
  approvalClaimDiagnostics?: readonly string[];
  securityNotice?: string;
  aiProvider: {
    available: boolean;
    configuredModel: string;
    mode: string;
    notice: string;
  };
  renderers: Array<{
    id: string;
    label: string;
    capabilities: string[];
    connected: boolean;
    reason?: string;
  }>;
}

export interface WorkspaceSnapshot {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  issuePlans: VersionedIssuePlan[];
  issueCompositions: IssueCompositionRecord[];
  designProfile: DesignProfile;
  archetypes: LayoutArchetype[];
  designDna?: ProjectDesignDnaSummaryDto;
}

export interface ProjectDesignDnaResponse {
  designProfile: DesignProfile;
  designDna: ProjectDesignDnaSummaryDto | null;
}

export interface GeneratedArtifactRecord {
  kind: string;
  fileId: string;
  sha256: string;
  validationStatus: string;
  fileName?: string;
  contentType?: string;
}

export interface ProductionJobResult {
  jobId: string;
  status: string;
  artifacts: GeneratedArtifactRecord[];
  warnings: string[];
  job?: { jobId: string; state: string; jobVersion: number };
  nativeMutationEnabled?: boolean;
}

export interface NativeJobSummary {
  jobId: string;
  state: string;
  jobVersion: number;
  createdAt: string;
  updatedAt: string;
  failureCode?: string;
  resultArtifactIds: string[];
}

export interface ValidateEditOperationResponse {
  valid: boolean;
  authorizationStatus?: string;
  nativeMutationEnabled?: boolean;
  message?: string;
  error?: string;
}

export interface StoryFlowAnalysisResponse {
  projectId: string;
  planId: string;
  planVersion: number;
  planDigest: string;
  articleId: string;
  articleSha256: string;
  sourceFileId: string;
  sourceIdmlSha256: string;
  targetStoryId: string;
  bindingStatus: IssuePlanArticleItem['bindingStatus'];
  bindingMatchesSelection: boolean;
  analysis: StoryFlowAnalysis;
}

export interface StoryFlowContinuationResponse {
  projectId: string;
  planId: string;
  planVersion: number;
  planDigest: string;
  articleId: string;
  articleSha256: string;
  sourceFileId: string;
  sourceIdmlSha256: string;
  targetStoryId: string;
  result: StoryContinuationPlanningResult;
}

export interface CompiledManuscriptLossFinding {
  sourcePath: string;
  blockId: string | null;
  construct: string;
  disposition: 'supported' | 'review-required' | 'unsupported';
  reason: string;
  evidenceText: string | null;
}

export interface CompiledManuscriptLossSummary {
  totalSourceBlocks: number;
  supportedBlocks: number;
  reviewRequiredBlocks: number;
  unsupportedBlocks: number;
  totalCharacters: number;
  preservedCharacters: number;
  reviewRequiredCharacters: number;
  unsupportedCharacters: number;
  totalCodePoints: number;
  tableCount: number;
  footnoteCount: number;
  endnoteCount: number;
  mediaAssetCount: number;
  fieldReferenceCount: number;
}

export interface CompiledManuscriptLossReport {
  format: 'folioweave-docx-loss-accounting-report';
  version: 1;
  sourceSha256: string;
  overallDisposition: 'supported' | 'review-required' | 'unsupported';
  summary: CompiledManuscriptLossSummary;
  findings: CompiledManuscriptLossFinding[];
}

export interface CompiledManuscriptResponse {
  contract: CompiledManuscriptCompositionContract;
  lossReport: CompiledManuscriptLossReport;
  lossReportDigest: string;
}

export interface StoryFlowRequestIdentity {
  planId: string;
  articleId: string;
  idmlFileId: string;
  storyId: string;
  expectedPlanVersion: number;
  expectedIdmlSha256: string;
  expectedArticleSha256: string;
}

export interface IssuePlanOptimizePreviewPayload {
  planId?: string;
  expectedVersion?: number;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  articles: IssuePlanArticleItem[];
  sectionConstraints?: IssueSectionConstraint[];
}

export interface IssuePlanOptimizePreviewResponse {
  dryRun: true;
  evidenceClassification: 'heuristic-unmeasured';
  nativeLayoutVerified: false;
  placements: PlannedArticlePlacement[];
  sections: PlannedSectionSummary[];
  budgetReport: BudgetValidationAndOptimizationReport;
  candidatePlans: AlternativeIssuePlanProposal[];
}

async function handleJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = typeof data.error === 'string' ? data.error : undefined;
    const message =
      (typeof data.message === 'string' && data.message) ||
      (typeof data.error === 'string' && data.error) ||
      `İstek başarısız oldu (HTTP ${res.status})`;
    throw new ApiHttpError(res.status, message, code);
  }
  return data as T;
}

export const api = {
  getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return apiFetch('/api/health', { signal }).then((r) => handleJson<HealthResponse>(r));
  },

  listProjects(signal?: AbortSignal): Promise<{ projects: ProjectRecord[] }> {
    return apiFetch('/api/projects', { signal }).then((r) => handleJson<{ projects: ProjectRecord[] }>(r));
  },

  createProject(payload: {
    name: string;
    publicationTitle: string;
    issnOrCode?: string;
  }): Promise<{ project: ProjectRecord }> {
    return apiFetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<{ project: ProjectRecord }>(r));
  },

  getProjectSnapshot(projectId: string, signal?: AbortSignal): Promise<WorkspaceSnapshot> {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}`, { signal }).then((r) =>
      handleJson<WorkspaceSnapshot>(r)
    );
  },

  getProjectSummaryPage(
    projectId: string,
    options?: PaginationQueryOptions
  ): Promise<WorkspaceSummary> {
    const query = buildPaginationQueryString(options);
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/summary${query}`, {
      signal: options?.signal,
    }).then((r) => handleJson<WorkspaceSummary>(r));
  },

  async getProjectSummary(projectId: string, signal?: AbortSignal): Promise<WorkspaceSummary> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const first = await this.getProjectSummaryPage(projectId, { signal });
        if (!first.pagination?.hasMore || !first.pagination.nextCursor) {
          return first;
        }
        const files = [...first.files];
        const idmlReports: Record<string, IdmlInspectionReportSummary> = { ...first.idmlReports };
        const articles = [...first.articles];
        const issuePlans = [...first.issuePlans];
        const issueCompositions = [...first.issueCompositions];
        const archetypes = [...first.designProfile.archetypes];
        let cursor: string | null = first.pagination.nextCursor;
        let lastPagination = first.pagination;

        while (cursor) {
          const page = await this.getProjectSummaryPage(projectId, { cursor, signal });
          files.push(...page.files);
          Object.assign(idmlReports, page.idmlReports);
          articles.push(...page.articles);
          issuePlans.push(...page.issuePlans);
          issueCompositions.push(...page.issueCompositions);
          archetypes.push(...page.designProfile.archetypes);
          lastPagination = page.pagination ?? lastPagination;
          cursor = page.pagination?.hasMore ? page.pagination.nextCursor : null;
        }

        return {
          ...first,
          files,
          idmlReports,
          articles,
          issuePlans,
          issueCompositions,
          designProfile: {
            ...first.designProfile,
            archetypes,
          },
          pagination: {
            ...lastPagination,
            hasMore: false,
            nextCursor: null,
          },
        };
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 409 && err.code === 'STALE_PAGINATION_CURSOR' && attempt === 0) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('Çalışma alanı özeti tutarlı bir sürümde yüklenemedi.');
  },

  getProjectArticlePage(
    projectId: string,
    articleId: string,
    options?: PaginationQueryOptions
  ): Promise<PaginatedArticleDetail> {
    const query = buildPaginationQueryString(options);
    return apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/articles/${encodeURIComponent(articleId)}${query}`,
      { signal: options?.signal }
    ).then((r) => handleJson<PaginatedArticleDetail>(r));
  },

  async getProjectArticle(
    projectId: string,
    articleId: string,
    signal?: AbortSignal
  ): Promise<StructuredArticle> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const first = await this.getProjectArticlePage(projectId, articleId, { signal });
        if (!first.pagination?.hasMore || !first.pagination.nextCursor) {
          const { pagination: _pagination, ...article } = first;
          return article;
        }
        const segments = [...first.segments];
        let cursor: string | null = first.pagination.nextCursor;
        while (cursor) {
          const page = await this.getProjectArticlePage(projectId, articleId, { cursor, signal });
          segments.push(...page.segments);
          cursor = page.pagination?.hasMore ? page.pagination.nextCursor : null;
        }
        const { pagination: _pagination, ...article } = first;
        return {
          ...article,
          segments,
        };
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 409 && err.code === 'STALE_PAGINATION_CURSOR' && attempt === 0) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('Makale içeriği tutarlı bir sürümde yüklenemedi.');
  },

  getProjectIdmlReportPage(
    projectId: string,
    fileId: string,
    options?: PaginationQueryOptions
  ): Promise<PaginatedIdmlInspectionReport> {
    const query = buildPaginationQueryString(options);
    return apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/idml-reports/${encodeURIComponent(fileId)}${query}`,
      { signal: options?.signal }
    ).then((r) => handleJson<PaginatedIdmlInspectionReport>(r));
  },

  async getProjectIdmlReport(
    projectId: string,
    fileId: string,
    signal?: AbortSignal
  ): Promise<IdmlInspectionReport> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const first = await this.getProjectIdmlReportPage(projectId, fileId, { signal });
        if (!first.pagination?.hasMore || !first.pagination.nextCursor) {
          const { pagination: _pagination, ...report } = first;
          return report;
        }
        const spreads = [...first.spreads];
        const stories = [...first.stories];
        const textFrames = [...first.textFrames];
        const imageFrames = [...first.imageFrames];
        const zipManifest = [...first.zipManifest];
        let cursor: string | null = first.pagination.nextCursor;
        while (cursor) {
          const page = await this.getProjectIdmlReportPage(projectId, fileId, { cursor, signal });
          spreads.push(...page.spreads);
          stories.push(...page.stories);
          textFrames.push(...page.textFrames);
          imageFrames.push(...page.imageFrames);
          zipManifest.push(...page.zipManifest);
          cursor = page.pagination?.hasMore ? page.pagination.nextCursor : null;
        }
        const { pagination: _pagination, ...report } = first;
        return {
          ...report,
          spreads,
          stories,
          textFrames,
          imageFrames,
          zipManifest,
        };
      } catch (err) {
        if (err instanceof ApiHttpError && err.status === 409 && err.code === 'STALE_PAGINATION_CURSOR' && attempt === 0) {
          continue;
        }
        throw err;
      }
    }
    throw new Error('IDML inceleme raporu tutarlı bir sürümde yüklenemedi.');
  },

  getCompiledManuscript(
    projectId: string,
    articleId: string
  ): Promise<CompiledManuscriptResponse> {
    return apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/articles/${encodeURIComponent(articleId)}/compiled-manuscript`,
      { cache: 'no-store' }
    ).then((r) => handleJson<CompiledManuscriptResponse>(r));
  },

  analyzeStoryFlow(projectId: string, payload: StoryFlowRequestIdentity, signal?: AbortSignal): Promise<StoryFlowAnalysisResponse> {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/story-flow/analysis`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal,
    }).then((response) => handleJson<StoryFlowAnalysisResponse>(response));
  },

  planStoryContinuation(projectId: string, payload: StoryFlowRequestIdentity & { expectedPlanDigest: string }, signal?: AbortSignal): Promise<StoryFlowContinuationResponse> {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/story-flow/continuation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
      signal,
    }).then((response) => handleJson<StoryFlowContinuationResponse>(response));
  },

  uploadFile(
    projectId: string,
    file: File
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
    artifact?: { artifactId: string; sha256: string; sizeBytes: number } | null;
    artifactStorage?:
      | { status: 'stored'; artifactId: string; alreadyPresent?: boolean }
      | { status: 'failed'; retryable: boolean; error: string };
    designDnaExtraction?:
      | { status: 'completed'; stateVersion: number }
      | { status: 'failed'; retryable: boolean; error: string }
      | { status: 'skipped' };
  }> {
    const form = new FormData();
    form.append('file', file);
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/files`, {
      method: 'POST',
      body: form,
    }).then((r) =>
      handleJson<{
        file: UploadedFileRecord;
        idmlReport?: IdmlInspectionReport;
        article?: StructuredArticle;
        artifact?: { artifactId: string; sha256: string; sizeBytes: number } | null;
        artifactStorage?:
          | { status: 'stored'; artifactId: string; alreadyPresent?: boolean }
          | { status: 'failed'; retryable: boolean; error: string };
        designDnaExtraction?:
          | { status: 'completed'; stateVersion: number }
          | { status: 'failed'; retryable: boolean; error: string }
          | { status: 'skipped' };
      }>(r)
    );
  },

  syncCommittedFileArtifact(
    projectId: string,
    fileId: string
  ): Promise<{
    file: UploadedFileRecord;
    artifact: { artifactId: string; sha256: string; sizeBytes: number };
    artifactStorage: { status: 'stored'; artifactId: string; alreadyPresent?: boolean };
  }> {
    return apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/artifact-sync`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      }
    ).then((r) =>
      handleJson<{
        file: UploadedFileRecord;
        artifact: { artifactId: string; sha256: string; sizeBytes: number };
        artifactStorage: { status: 'stored'; artifactId: string; alreadyPresent?: boolean };
      }>(r)
    );
  },

  loadSyntheticFixture(
    projectId: string,
    fixtureKey: string
  ): Promise<{
    file: UploadedFileRecord;
    idmlReport?: IdmlInspectionReport;
    article?: StructuredArticle;
  }> {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/fixtures`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fixtureKey }),
    }).then((r) =>
      handleJson<{
        file: UploadedFileRecord;
        idmlReport?: IdmlInspectionReport;
        article?: StructuredArticle;
      }>(r)
    );
  },

  previewIssuePlanOptimization(
    projectId: string,
    payload: IssuePlanOptimizePreviewPayload
  ): Promise<IssuePlanOptimizePreviewResponse> {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/issue-plans/optimize-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
    }).then((r) => handleJson<IssuePlanOptimizePreviewResponse>(r));
  },

  updateIssuePlan(
    planId: string,
    payload: {
      expectedVersion: number;
      issueTitle?: string;
      issueNumber?: string;
      targetPageBudget?: number;
      status?: VersionedIssuePlan['status'];
      articles?: IssuePlanArticleItem[];
      sectionConstraints?: IssueSectionConstraint[];
      reviewedTransition?: ReviewedSectionTransition;
    }
  ): Promise<{ plan: VersionedIssuePlan; warnings: string[]; transitionRecord?: IssuePlanTransitionAuditRecord }> {
    return apiFetch(`/api/issue-plans/${encodeURIComponent(planId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) =>
      handleJson<{ plan: VersionedIssuePlan; warnings: string[]; transitionRecord?: IssuePlanTransitionAuditRecord }>(r)
    );
  },

  validateEditOperation(payload: {
    fileId: string;
    operation: EditOperation;
  }): Promise<ValidateEditOperationResponse> {
    return apiFetch('/api/operations/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(async (r) => {
      const data = await r.json();
      return data as ValidateEditOperationResponse;
    });
  },

  runRenderJob(payload: {
    adapterId: string;
    projectId: string;
    issuePlanId: string;
    sourceFileId: string;
    idempotencyKey: string;
  }): Promise<ProductionJobResult> {
    return apiFetch('/api/render-jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<ProductionJobResult>(r));
  },

  listRenderJobs(projectId: string): Promise<{ jobs: NativeJobSummary[] }> {
    const query = new URLSearchParams({ projectId });
    return apiFetch(`/api/render-jobs?${query}`, { cache: 'no-store' }).then((r) => handleJson<{ jobs: NativeJobSummary[] }>(r));
  },

  generateProductionOutput(payload: {
    projectId: string;
    planId: string;
    layoutFileId: string;
    idempotencyKey: string;
  }): Promise<ProductionJobResult> {
    return apiFetch(`/api/issue-plans/${encodeURIComponent(payload.planId)}/production-output`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<ProductionJobResult>(r));
  },

  composeIdml(payload: IssueCompositionRequest): Promise<{
    composition: IssueCompositionRecordV2;
    job: { jobId: string; state: string };
    idmlDownloadUrl: string;
    qcDownloadUrl: string;
    nativeLayoutVerified: false;
  }> {
    return apiFetch(`/api/issue-plans/${encodeURIComponent(payload.planId)}/compose-idml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((response) => handleJson(response));
  },

  getComposition(compositionId: string, projectId: string): Promise<{
    composition: IssueCompositionRecordV2;
    job: { jobId: string; state: string };
    idmlDownloadUrl: string;
    qcDownloadUrl: string;
  }> {
    const query = new URLSearchParams({ projectId });
    return apiFetch(`/api/compositions/${encodeURIComponent(compositionId)}?${query}`).then((response) => handleJson(response));
  },

  suggestArticleWithAI(payload: {
    projectId: string;
    articleId: string;
    grant: string;
  }): Promise<{ proposal: AIArticleProposal }> {
    return apiFetch('/api/ai/suggest-article', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<{ proposal: AIArticleProposal }>(r));
  },

  async consentToAISuggestion(payload: { projectId: string; articleId: string }): Promise<{ grant: string; expiresInMs: number }> {
    const disclosure = await apiFetch('/api/ai/disclosure').then((r) => handleJson<{ provider: string; purpose: string; scope: string; retention: string; disclosureVersion: string }>(r));
    const approved = window.confirm(`${disclosure.provider} — açık onay\n\nAmaç: ${disclosure.purpose}\n\nGönderilecek veri: ${disclosure.scope}\n\nSaklama ve kullanım: ${disclosure.retention}\n\nDevam ederseniz bu makale için iki dakika içinde tek kullanımlık onay verilir.`);
    if (!approved) throw new Error('AI_CONSENT_CANCELLED');
    return apiFetch('/api/ai/consent', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, confirmed: true, disclosureVersion: disclosure.disclosureVersion }),
    }).then((r) => handleJson<{ grant: string; expiresInMs: number }>(r));
  },

  getDesignDna(
    projectId: string,
    eraId?: string,
    signal?: AbortSignal
  ): Promise<ProjectDesignDnaResponse> {
    const trimmedEraId = eraId?.trim();
    const query = trimmedEraId ? `?${new URLSearchParams({ eraId: trimmedEraId }).toString()}` : '';
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/design-dna${query}`, {
      cache: 'no-store',
      signal,
    }).then((r) => handleJson<ProjectDesignDnaResponse>(r));
  },

  getDesignDnaBundle(
    projectId: string,
    eraId?: string,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    const query = eraId ? `?${new URLSearchParams({ eraId }).toString()}` : '';
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/design-dna/bundle${query}`, {
      cache: 'no-store',
      signal,
    }).then((r) => handleJson<Record<string, unknown>>(r));
  },

  extractDesignDna(
    projectId: string,
    payload: { eraId?: string; eraLabel?: string } = {}
  ): Promise<{ designProfile: DesignProfile; designDna: ProjectDesignDnaSummaryDto }> {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/design-dna/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
    }).then((r) =>
      handleJson<{ designProfile: DesignProfile; designDna: ProjectDesignDnaSummaryDto }>(r)
    );
  },

  reviewDesignDnaRule(
    projectId: string,
    ruleId: string,
    payload: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ): Promise<{
    rule: SynthesizedDesignRule;
    designProfile: DesignProfile;
    designDna: ProjectDesignDnaSummaryDto;
  }> {
    return apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/design-dna/rules/${encodeURIComponent(ruleId)}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
      }
    ).then((r) =>
      handleJson<{
        rule: SynthesizedDesignRule;
        designProfile: DesignProfile;
        designDna: ProjectDesignDnaSummaryDto;
      }>(r)
    );
  },

  reviewDesignDnaArchetype(
    projectId: string,
    archetypeId: string,
    payload: {
      decision: 'approved' | 'rejected';
      actorId: string;
      reason: string;
      expectedEraId?: string;
      expectedStateVersion: number;
    }
  ): Promise<{
    archetype: ProvenanceRichLayoutArchetype;
    designProfile: DesignProfile;
    designDna: ProjectDesignDnaSummaryDto;
  }> {
    return apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/design-dna/archetypes/${encodeURIComponent(archetypeId)}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store',
      }
    ).then((r) =>
      handleJson<{
        archetype: ProvenanceRichLayoutArchetype;
        designProfile: DesignProfile;
        designDna: ProjectDesignDnaSummaryDto;
      }>(r)
    );
  },

  recordDesignDnaOverride(
    projectId: string,
    payload: {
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
    trace: EditorialOverrideTraceDto;
    chainVerification: { valid: true; count: number } | { valid: false; error: string };
    designDna: ProjectDesignDnaSummaryDto;
  }> {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/design-dna/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      cache: 'no-store',
    }).then((r) =>
      handleJson<{
        trace: EditorialOverrideTraceDto;
        chainVerification: { valid: true; count: number } | { valid: false; error: string };
        designDna: ProjectDesignDnaSummaryDto;
      }>(r)
    );
  },
};
