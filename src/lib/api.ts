import { z } from 'zod';
import {
  AIArticleProposal,
  AIArticleProposalSchema,
  AlternativeIssuePlanProposal,
  BudgetValidationAndOptimizationReport,
  CompiledManuscriptCompositionContract,
  CompositionProfileRef,
  DesignEra,
  DesignProfile,
  EditOperation,
  IdmlInspectionReport,
  IssuePlanArticleItem,
  IssuePlanTransitionAuditRecord,
  IssueSectionConstraint,
  IssueCompositionRecord,
  IssueCompositionRecordV2,
  IssueCompositionRequest,
  LayoutArchetype,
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
} from '../../packages/contracts/src/index.ts';
import { apiFetch } from './local-api-token.ts';
import { fetchWithTimeout } from './timed-fetch.ts';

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

export interface TurkishTypographyDiagnosticSummary {
  code:
    | 'NON_NFC_TURKISH_DIACRITIC'
    | 'TURKISH_CASE_FOLD_SENSITIVITY_DETECTED'
    | 'CONSECUTIVE_SOFT_HYPHENS'
    | 'MISPLACED_SOFT_HYPHEN_BOUNDARY'
    | 'APOSTROPHE_HYPHEN_SEQUENCE';
  severity: 'warning' | 'info';
  detail: string;
  offset?: number;
}

export interface TurkishTypographyAuditSummary {
  schemaVersion: string;
  locale: 'tr-TR';
  sourceSha256: string;
  isNfcNormalized: boolean;
  nonNfcSequenceCount: number;
  diacriticCounts: {
    ç: number;
    ğ: number;
    ı: number;
    İ: number;
    ö: number;
    ş: number;
    ü: number;
  };
  caseFolding: {
    turkishLowerDiffersFromDefault: boolean;
    turkishUpperDiffersFromDefault: boolean;
    trRoundTripPreserved: boolean;
  };
  hyphenation: {
    softHyphenCount: number;
    consecutiveSoftHyphenCount: number;
    boundarySoftHyphenCount: number;
    hardHyphenCount: number;
  };
  diagnostics: TurkishTypographyDiagnosticSummary[];
  proseUnchanged: true;
  nativeHyphenationVerified: false;
}

export interface ScriptDirectionDiagnosticSummary {
  code:
    | 'RTL_CONTENT_WITHOUT_EXPLICIT_DIRECTION'
    | 'MIXED_SCRIPT_BIDI_REVIEW_REQUIRED'
    | 'DIRECTION_MISMATCH_DECLARED_LTR_DETECTED_RTL'
    | 'DIRECTION_MISMATCH_DECLARED_RTL_DETECTED_LTR';
  severity: 'warning' | 'info';
  detail: string;
}

export interface ScriptDirectionalitySummary {
  schemaVersion: string;
  declaredDirection: 'ltr' | 'rtl' | 'auto' | 'mixed' | null;
  detectedDirection: 'ltr' | 'rtl' | 'mixed' | 'neutral';
  resolvedDirection: 'ltr' | 'rtl' | 'mixed';
  counts: {
    latinChars: number;
    turkishSpecificChars: number;
    arabicChars: number;
    hebrewChars: number;
    rtlTotalChars: number;
  };
  requiresExplicitDirectionMetadata: boolean;
  reviewRequired: boolean;
  diagnostics: ScriptDirectionDiagnosticSummary[];
  proseUnchanged: true;
  nativeLayoutVerified: false;
}

export interface ArticleTypographyDirectionAudit {
  articleId: string;
  sourceFileId: string;
  sourceSha256: string;
  turkishTypography: TurkishTypographyAuditSummary;
  scriptDirectionality: ScriptDirectionalitySummary;
  proseUnchanged: true;
  nativeHyphenationVerified: false;
  nativeLayoutVerified: false;
}

export interface WorkspaceSnapshot {
  project: ProjectRecord;
  files: UploadedFileRecord[];
  idmlReports: Record<string, IdmlInspectionReport>;
  articles: StructuredArticle[];
  articleTypographyAudits?: Record<string, ArticleTypographyDirectionAudit>;
  issuePlans: VersionedIssuePlan[];
  issueCompositions: IssueCompositionRecord[];
  designProfile: DesignProfile;
  archetypes: LayoutArchetype[];
  designDna?: ProjectDesignDnaSummaryDto;
}

import type {
  IdmlInspectionReportSummaryDto,
  PaginatedResponseDto,
  ProjectOverviewCountsDto,
  ProjectOverviewDto,
  StructuredArticleSummaryDto,
} from './api-pagination-types.ts';

export type {
  IdmlInspectionReportSummaryDto,
  PaginatedResponseDto,
  ProjectOverviewCountsDto,
  ProjectOverviewDto,
  StructuredArticleSummaryDto,
};

export interface ProjectDesignDnaResponse {
  designProfile: DesignProfile;
  designDna: ProjectDesignDnaSummaryDto | null;
  projectRevision?: number;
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

export const DEFAULT_AI_FETCH_TIMEOUT_MS = 20_000;

export interface IssuePlanCreatePayload {
  projectId: string;
  planId?: string;
  publicationId?: string;
  issueTitle?: string;
  issueNumber?: string;
  targetPageBudget?: number;
  articles?: IssuePlanArticleItem[];
  sectionConstraints?: IssueSectionConstraint[];
  compositionProfileRef?: CompositionProfileRef;
  isSampleData?: boolean;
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
  readOnlyPreview: true;
  evidenceClassification: 'heuristic-unmeasured';
  nativeLayoutVerified: false;
  humanApprovalRequired: true;
  planVersion: number | null;
  placements: PlannedArticlePlacement[];
  sections: PlannedSectionSummary[];
  budgetReport: BudgetValidationAndOptimizationReport;
  candidatePlans: AlternativeIssuePlanProposal[];
}

export class ApiHttpError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.code = code;
  }
}

async function handleJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const rawError = typeof data.error === 'string' ? data.error : undefined;
    throw new ApiHttpError(
      rawError || `İstek başarısız oldu (HTTP ${res.status})`,
      res.status,
      rawError
    );
  }
  return data as T;
}

function buildPaginationQuery(options?: {
  limit?: number;
  cursor?: string | null;
  fields?: 'summary' | 'full';
}): string {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  if (options?.cursor) params.set('cursor', options.cursor);
  if (options?.fields) params.set('fields', options.fields);
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

function updateDesignProfile(projectId: string, operation: 'extract' | 'active-era', payload: object) {
  return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/design-dna/${operation}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  }).then(handleJson<{ designProfile: DesignProfile; designDna: ProjectDesignDnaSummaryDto; projectRevision?: number }>);
}

const disclosureText = z.string().trim().min(1);
const aiDisclosureSchema = z.object({
  provider: disclosureText,
  purpose: disclosureText,
  scope: disclosureText,
  retention: disclosureText,
  disclosureVersion: z.literal('gemini-minimized-v1'),
});
const aiGrantSchema = z.object({ grant: z.string().regex(/^\S+$/), expiresInMs: z.number().int().positive() });
const aiSuggestionSchema = z.object({ proposal: AIArticleProposalSchema });

function fetchAIJson<T>(
  input: string,
  schema: z.ZodType<T>,
  init: RequestInit = {},
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  return fetchWithTimeout(input, init, async response => {
    const result = schema.safeParse(await handleJson<unknown>(response));
    if (!result.success) throw new Error('Gemini isteği için geçersiz yanıt alındı. İşlem durduruldu.');
    return result.data;
  }, {
    ...options,
    defaultTimeoutMs: DEFAULT_AI_FETCH_TIMEOUT_MS,
    timeoutErrorCode: 'AI_REQUEST_TIMEOUT',
  });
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

  getProjectOverview(projectId: string, signal?: AbortSignal): Promise<ProjectOverviewDto> {
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/overview`, { signal }).then((r) =>
      handleJson<ProjectOverviewDto>(r)
    );
  },

  listProjectFiles(
    projectId: string,
    options?: { limit?: number; cursor?: string | null; signal?: AbortSignal }
  ): Promise<PaginatedResponseDto<UploadedFileRecord>> {
    const query = buildPaginationQuery(options);
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/files${query}`, {
      signal: options?.signal,
    }).then((r) => handleJson<PaginatedResponseDto<UploadedFileRecord>>(r));
  },

  listProjectArticles(
    projectId: string,
    options?: { limit?: number; cursor?: string | null; fields?: 'summary' | 'full'; signal?: AbortSignal }
  ): Promise<PaginatedResponseDto<StructuredArticle | StructuredArticleSummaryDto>> {
    const query = buildPaginationQuery(options);
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/articles${query}`, {
      signal: options?.signal,
    }).then((r) =>
      handleJson<PaginatedResponseDto<StructuredArticle | StructuredArticleSummaryDto>>(r)
    );
  },

  getProjectArticle(
    projectId: string,
    articleId: string,
    signal?: AbortSignal
  ): Promise<{ article: StructuredArticle; projectRevision: number }> {
    return apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/articles/${encodeURIComponent(articleId)}`,
      { signal }
    ).then((r) => handleJson<{ article: StructuredArticle; projectRevision: number }>(r));
  },

  listProjectIdmlReports(
    projectId: string,
    options?: { limit?: number; cursor?: string | null; fields?: 'summary' | 'full'; signal?: AbortSignal }
  ): Promise<PaginatedResponseDto<IdmlInspectionReport | IdmlInspectionReportSummaryDto>> {
    const query = buildPaginationQuery(options);
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/idml-reports${query}`, {
      signal: options?.signal,
    }).then((r) =>
      handleJson<PaginatedResponseDto<IdmlInspectionReport | IdmlInspectionReportSummaryDto>>(r)
    );
  },

  getProjectIdmlReport(
    projectId: string,
    fileId: string,
    signal?: AbortSignal
  ): Promise<{ idmlReport: IdmlInspectionReport; projectRevision: number }> {
    return apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/idml-reports/${encodeURIComponent(fileId)}`,
      { signal }
    ).then((r) => handleJson<{ idmlReport: IdmlInspectionReport; projectRevision: number }>(r));
  },

  listProjectIssuePlans(
    projectId: string,
    options?: { limit?: number; cursor?: string | null; signal?: AbortSignal }
  ): Promise<PaginatedResponseDto<VersionedIssuePlan>> {
    const query = buildPaginationQuery(options);
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/issue-plans${query}`, {
      signal: options?.signal,
    }).then((r) => handleJson<PaginatedResponseDto<VersionedIssuePlan>>(r));
  },

  listProjectCompositions(
    projectId: string,
    options?: { limit?: number; cursor?: string | null; signal?: AbortSignal }
  ): Promise<PaginatedResponseDto<IssueCompositionRecord>> {
    const query = buildPaginationQuery(options);
    return apiFetch(`/api/projects/${encodeURIComponent(projectId)}/compositions${query}`, {
      signal: options?.signal,
    }).then((r) => handleJson<PaginatedResponseDto<IssueCompositionRecord>>(r));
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
    typographyAudit?: ArticleTypographyDirectionAudit;
    artifact?: { artifactId: string; sha256: string; sizeBytes: number } | null;
    artifactStorage?:
      | { status: 'stored'; artifactId: string; alreadyPresent?: boolean }
      | { status: 'failed'; retryable: boolean; error: string };
    designDnaExtraction?:
      | { status: 'completed'; stateVersion: number }
      | { status: 'failed'; retryable: boolean; error: string }
      | { status: 'skipped' };
    projectRevision?: number;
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
        typographyAudit?: ArticleTypographyDirectionAudit;
        artifact?: { artifactId: string; sha256: string; sizeBytes: number } | null;
        artifactStorage?:
          | { status: 'stored'; artifactId: string; alreadyPresent?: boolean }
          | { status: 'failed'; retryable: boolean; error: string };
        designDnaExtraction?:
          | { status: 'completed'; stateVersion: number }
          | { status: 'failed'; retryable: boolean; error: string }
          | { status: 'skipped' };
        projectRevision?: number;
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
    projectRevision?: number;
    typographyAudit?: ArticleTypographyDirectionAudit;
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
        projectRevision?: number;
        typographyAudit?: ArticleTypographyDirectionAudit;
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

  createIssuePlan(
    payload: IssuePlanCreatePayload
  ): Promise<{ plan: VersionedIssuePlan; warnings: string[] }> {
    return apiFetch('/api/issue-plans', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) => handleJson<{ plan: VersionedIssuePlan; warnings: string[] }>(r));
  },

  listIssuePlanTransitions(
    planId: string,
    signal?: AbortSignal
  ): Promise<{ transitions: IssuePlanTransitionAuditRecord[] }> {
    return apiFetch(`/api/issue-plans/${encodeURIComponent(planId)}/transitions`, {
      cache: 'no-store',
      signal,
    }).then((r) => handleJson<{ transitions: IssuePlanTransitionAuditRecord[] }>(r));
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
  ): Promise<{
    plan: VersionedIssuePlan;
    warnings: string[];
    transitionRecord?: IssuePlanTransitionAuditRecord;
    projectRevision?: number;
  }> {
    return apiFetch(`/api/issue-plans/${encodeURIComponent(planId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).then((r) =>
      handleJson<{
        plan: VersionedIssuePlan;
        warnings: string[];
        transitionRecord?: IssuePlanTransitionAuditRecord;
        projectRevision?: number;
      }>(r)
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
    projectRevision?: number;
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

  suggestArticleWithAI(
    payload: {
      projectId: string;
      articleId: string;
      grant: string;
    },
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ proposal: AIArticleProposal }> {
    return fetchAIJson('/api/ai/suggest-article', aiSuggestionSchema, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, options);
  },

  async consentToAISuggestion(payload: { projectId: string; articleId: string }): Promise<{ grant: string; expiresInMs: number }> {
    const disclosure = await fetchAIJson('/api/ai/disclosure', aiDisclosureSchema);
    // The editor's decision has no deadline. Each network exchange has its own timer.
    const approved = window.confirm(`${disclosure.provider} — açık onay\n\nAmaç: ${disclosure.purpose}\n\nGönderilecek veri: ${disclosure.scope}\n\nSaklama ve kullanım: ${disclosure.retention}\n\nDevam ederseniz bu makale için iki dakika içinde tek kullanımlık onay verilir.`);
    if (!approved) throw new Error('AI_CONSENT_CANCELLED');
    return fetchAIJson('/api/ai/consent', aiGrantSchema, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, confirmed: true, disclosureVersion: disclosure.disclosureVersion }),
    });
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
  ): Promise<{ designProfile: DesignProfile; designDna: ProjectDesignDnaSummaryDto; projectRevision?: number }> {
    return updateDesignProfile(projectId, 'extract', payload);
  },

  setActiveDesignEra(
    projectId: string,
    payload: { eraId: string; expectedStateVersion: number }
  ): Promise<{ designProfile: DesignProfile; designDna: ProjectDesignDnaSummaryDto; projectRevision?: number }> {
    return updateDesignProfile(projectId, 'active-era', payload);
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
    projectRevision?: number;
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
        projectRevision?: number;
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
    projectRevision?: number;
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
        projectRevision?: number;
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
    projectRevision?: number;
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
        projectRevision?: number;
      }>(r)
    );
  },
};
