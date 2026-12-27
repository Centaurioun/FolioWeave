import { z } from 'zod';
import {
  type LockedArticleConstraint,
  SCHEMA_VERSION,
  type StructuredArticle,
  type VersionedIssuePlan,
} from '../../packages/contracts/src/index.ts';
import {
  computeLayoutConstraintHash,
  type LayoutConstraintContract,
  LayoutConstraintContractSchema,
  verifyLayoutConstraintContractIntegrity,
  type WritingDirection,
} from '../../packages/issue-planner/src/layout-constraint-contract.ts';
import {
  auditTurkishTypography,
  detectUnicodeScriptsAndDirection,
  type ScriptDirectionalityReport,
  type TurkishTypographyAuditReport,
} from '../../packages/issue-planner/src/script-typography-checks.ts';
import {
  guardPaginationPlanProposal,
  type PaginationGuardResult,
  type SourceProseSnapshot,
} from '../../packages/story-flow/src/pagination-guards.ts';
import type { ProjectRepository } from './repository.ts';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

export const SourceProseSnapshotSchema = z
  .object({
    articleId: z.string().min(1),
    blockIds: z.array(z.string().min(1)),
    wordCount: z.number().int().min(0),
  })
  .strict();

export const VerifyIssuePlanGuardsRequestSchema = z
  .object({
    expectedVersion: z.number().int().positive().optional(),
    expectedLayoutConstraintSha256: z.string().min(1).optional(),
    proposedProse: z.array(SourceProseSnapshotSchema).optional(),
  })
  .strict();

export type VerifyIssuePlanGuardsRequest = z.infer<typeof VerifyIssuePlanGuardsRequestSchema>;

export interface ArticleTypographyAuditEntry {
  articleId: string;
  title: string;
  sourceFileId: string;
  sourceFileName: string;
  sourceSha256: string;
  segmentCount: number;
  wordCount: number;
  turkishTypography: TurkishTypographyAuditReport;
  scriptDirectionality: ScriptDirectionalityReport;
}

export interface ProjectTypographyAuditResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  projectId: string;
  auditedAt: string;
  articleCount: number;
  summary: {
    nonNfcArticleCount: number;
    softHyphenWarningArticleCount: number;
    bidiReviewRequiredCount: number;
    totalTypographyDiagnostics: number;
    totalDirectionDiagnostics: number;
  };
  articles: ArticleTypographyAuditEntry[];
  proseUnchanged: true;
  nativeLayoutVerified: false;
  nativeHyphenationVerified: false;
}

export interface IssuePlanGuardVerificationResponse {
  schemaVersion: typeof SCHEMA_VERSION;
  planId: string;
  projectId: string;
  planVersion: number;
  verifiedAt: string;
  paginationGuard: PaginationGuardResult;
  layoutConstraintContract: LayoutConstraintContract;
  canonicalSha256: string;
  contractIntegrityVerified: boolean;
  proseUnchanged: true;
  nativeLayoutVerified: false;
  nativeHyphenationVerified: false;
}

export class PreflightGuardError extends Error {
  constructor(
    public readonly status: 400 | 404 | 409 | 422,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'PreflightGuardError';
  }
}

function extractArticleAuditText(article: StructuredArticle): string {
  if (article.segments.length === 0) {
    return article.title;
  }
  return article.segments.map((segment) => segment.text).join('\n');
}

function resolvePlanWritingDirection(articles: readonly StructuredArticle[]): WritingDirection {
  let hasLtr = false;
  let hasRtl = false;
  for (const article of articles) {
    const report = detectUnicodeScriptsAndDirection(extractArticleAuditText(article));
    if (report.detectedDirection === 'mixed') return 'mixed';
    if (report.detectedDirection === 'rtl') hasRtl = true;
    if (report.detectedDirection === 'ltr') hasLtr = true;
  }
  if (hasLtr && hasRtl) return 'mixed';
  if (hasRtl) return 'rtl';
  return 'ltr';
}

/**
 * Read-only, deterministic Turkish typography and BiDi directionality audit across all
 * DOCX articles in a project. Never mutates source prose or persisted workspace data.
 */
export function auditProjectTypography(
  repository: ProjectRepository,
  projectId: string
): ProjectTypographyAuditResponse | null {
  const snapshot = repository.getWorkspaceSnapshot(projectId);
  if (!snapshot) {
    return null;
  }

  const auditedArticles: ArticleTypographyAuditEntry[] = snapshot.articles.map((article) => {
    const rawText = extractArticleAuditText(article);
    const turkishTypography = auditTurkishTypography(rawText);
    const scriptDirectionality = detectUnicodeScriptsAndDirection(rawText);
    return {
      articleId: article.articleId,
      title: article.title,
      sourceFileId: article.sourceFileId,
      sourceFileName: article.sourceFileName,
      sourceSha256: article.sourceSha256,
      segmentCount: article.segments.length,
      wordCount: article.lossAccounting.totalWordsExtracted,
      turkishTypography,
      scriptDirectionality,
    };
  });

  const nonNfcArticleCount = auditedArticles.filter((entry) => !entry.turkishTypography.isNfcNormalized).length;
  const softHyphenWarningArticleCount = auditedArticles.filter((entry) =>
    entry.turkishTypography.diagnostics.some((diagnostic) => diagnostic.severity === 'warning' && diagnostic.code !== 'NON_NFC_TURKISH_DIACRITIC')
  ).length;
  const bidiReviewRequiredCount = auditedArticles.filter((entry) => entry.scriptDirectionality.reviewRequired).length;
  const totalTypographyDiagnostics = auditedArticles.reduce(
    (sum, entry) => sum + entry.turkishTypography.diagnostics.length,
    0
  );
  const totalDirectionDiagnostics = auditedArticles.reduce(
    (sum, entry) => sum + entry.scriptDirectionality.diagnostics.length,
    0
  );

  return {
    schemaVersion: SCHEMA_VERSION,
    projectId: snapshot.project.projectId,
    auditedAt: new Date().toISOString(),
    articleCount: auditedArticles.length,
    summary: {
      nonNfcArticleCount,
      softHyphenWarningArticleCount,
      bidiReviewRequiredCount,
      totalTypographyDiagnostics,
      totalDirectionDiagnostics,
    },
    articles: auditedArticles,
    proseUnchanged: true,
    nativeLayoutVerified: false,
    nativeHyphenationVerified: false,
  };
}

/**
 * Deterministically build the canonical LayoutConstraintContract and SHA-256 digest
 * for an issue plan without modifying persisted state.
 */
export function buildLayoutConstraintContractForPlan(
  plan: VersionedIssuePlan,
  repository: ProjectRepository
): { contract: LayoutConstraintContract; canonicalSha256: string } {
  const referencedArticles: StructuredArticle[] = [];
  const sourceDocumentFingerprints: Record<string, string> = {};

  for (const item of plan.articles) {
    const article = repository.getArticle(item.articleId);
    if (article) {
      referencedArticles.push(article);
      if (SHA256_HEX_RE.test(article.sourceSha256)) {
        sourceDocumentFingerprints[`article:${article.articleId}`] = article.sourceSha256.toLowerCase();
      }
    }
    if (item.targetIssueFileId) {
      const targetFile = repository.getFile(item.targetIssueFileId);
      if (targetFile && SHA256_HEX_RE.test(targetFile.sha256)) {
        sourceDocumentFingerprints[`layout:${targetFile.fileId}`] = targetFile.sha256.toLowerCase();
      }
    }
  }

  const lockedArticles: LockedArticleConstraint[] = plan.articles
    .filter((item) => item.locked)
    .map((item) => ({
      articleId: item.articleId,
      lockedPosition: item.position,
      lockedSectionLabel: item.sectionLabel,
      ...(item.archetypeCandidates[0] ? { lockedArchetypeId: item.archetypeCandidates[0] } : {}),
      ...(item.targetIssueFileId !== undefined ? { targetIssueFileId: item.targetIssueFileId } : {}),
      ...(item.targetStoryId !== undefined ? { targetStoryId: item.targetStoryId } : {}),
    }));

  const contract = LayoutConstraintContractSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    planId: plan.planId,
    projectId: plan.projectId,
    expectedPlanVersion: plan.version,
    targetPageBudget: plan.targetPageBudget,
    writingDirection: resolvePlanWritingDirection(referencedArticles),
    typographyLocale: 'tr-TR',
    evidenceClassification: 'heuristic-unmeasured',
    nativeLayoutVerified: false,
    sourceDocumentFingerprints,
    sectionConstraints: plan.sectionConstraints ?? [],
    lockedArticles,
    notes: [],
  });

  const canonicalSha256 = computeLayoutConstraintHash(contract);
  return { contract, canonicalSha256 };
}

export function buildSourceProseSnapshotsForPlan(
  plan: VersionedIssuePlan,
  repository: ProjectRepository
): SourceProseSnapshot[] {
  const snapshots: SourceProseSnapshot[] = [];
  const seen = new Set<string>();
  for (const item of plan.articles) {
    if (seen.has(item.articleId)) continue;
    seen.add(item.articleId);
    const article = repository.getArticle(item.articleId);
    if (!article) continue;
    snapshots.push({
      articleId: article.articleId,
      blockIds: article.segments.map((segment) => segment.sourceBlockId),
      wordCount: article.lossAccounting.totalWordsExtracted,
    });
  }
  return snapshots;
}

/**
 * On-demand read-only verification of pagination guards and canonical layout constraint
 * contract integrity for an existing issue plan.
 */
export function verifyIssuePlanGuards(
  repository: ProjectRepository,
  planId: string,
  rawBody: unknown = {}
): IssuePlanGuardVerificationResponse | null {
  const plan = repository.getIssuePlan(planId);
  if (!plan) {
    return null;
  }

  const parsedRequest = VerifyIssuePlanGuardsRequestSchema.safeParse(rawBody ?? {});
  if (!parsedRequest.success) {
    throw new PreflightGuardError(
      400,
      'INVALID_VERIFY_GUARDS_REQUEST',
      'Plan koruma doğrulama isteği geçersiz.',
      parsedRequest.error.issues
    );
  }

  const { expectedVersion, expectedLayoutConstraintSha256, proposedProse } = parsedRequest.data;
  const sourceProse = buildSourceProseSnapshotsForPlan(plan, repository);

  let paginationGuard: PaginationGuardResult;
  try {
    paginationGuard = guardPaginationPlanProposal({
      plan,
      expectedVersion: expectedVersion ?? plan.version,
      sourceProse,
      proposedProse: proposedProse ?? sourceProse,
    });
  } catch (error) {
    const message = (error as Error).message;
    const status = message.includes('SURUM_CAKISMASI') ? 409 : 422;
    throw new PreflightGuardError(status, 'PAGINATION_GUARD_FAILED', message);
  }

  const { contract, canonicalSha256 } = buildLayoutConstraintContractForPlan(plan, repository);
  let contractIntegrityVerified = false;
  if (expectedLayoutConstraintSha256 !== undefined) {
    try {
      verifyLayoutConstraintContractIntegrity(contract, expectedLayoutConstraintSha256);
      contractIntegrityVerified = true;
    } catch (error) {
      throw new PreflightGuardError(
        422,
        'LAYOUT_CONSTRAINT_CONTRACT_MISMATCH',
        (error as Error).message
      );
    }
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    planId: plan.planId,
    projectId: plan.projectId,
    planVersion: plan.version,
    verifiedAt: new Date().toISOString(),
    paginationGuard,
    layoutConstraintContract: contract,
    canonicalSha256,
    contractIntegrityVerified,
    proseUnchanged: true,
    nativeLayoutVerified: false,
    nativeHyphenationVerified: false,
  };
}

/**
 * Opt-in strict guard verification for `PATCH /api/issue-plans/:id`.
 * Only runs when `expectedLayoutConstraintSha256` or `enforcePaginationGuards` is supplied.
 */
export function verifyOptionalPlanPatchGuards(options: {
  existingPlan: VersionedIssuePlan;
  updatedPlan: VersionedIssuePlan;
  repository: ProjectRepository;
  expectedLayoutConstraintSha256?: string;
  enforcePaginationGuards?: boolean;
}): {
  paginationGuard?: PaginationGuardResult;
  canonicalSha256?: string;
  warnings: string[];
} {
  const {
    existingPlan,
    updatedPlan,
    repository,
    expectedLayoutConstraintSha256,
    enforcePaginationGuards,
  } = options;

  if (expectedLayoutConstraintSha256 !== undefined) {
    const { contract } = buildLayoutConstraintContractForPlan(existingPlan, repository);
    verifyLayoutConstraintContractIntegrity(contract, expectedLayoutConstraintSha256);
  }

  if (!enforcePaginationGuards) {
    if (expectedLayoutConstraintSha256 !== undefined) {
      const { canonicalSha256 } = buildLayoutConstraintContractForPlan(updatedPlan, repository);
      return { canonicalSha256, warnings: [] };
    }
    return { warnings: [] };
  }

  const sourceProse = buildSourceProseSnapshotsForPlan(updatedPlan, repository);
  const paginationGuard = guardPaginationPlanProposal({
    plan: updatedPlan,
    expectedVersion: updatedPlan.version,
    sourceProse,
    proposedProse: sourceProse,
  });
  const { canonicalSha256 } = buildLayoutConstraintContractForPlan(updatedPlan, repository);
  return {
    paginationGuard,
    canonicalSha256,
    warnings: paginationGuard.warnings,
  };
}
