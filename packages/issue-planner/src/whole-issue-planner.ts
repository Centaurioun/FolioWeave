import {
  type AlternativeIssuePlanProposal,
  type ArticleClassificationReport,
  type ConstraintDiagnostic,
  type IdmlInspectionReport,
  type IssuePlanArticleItem,
  type IssueSectionConstraint,
  type LayoutArchetype,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  SCHEMA_VERSION,
  type StructuredArticle,
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
  WholeIssuePlanningResultSchema,
} from '../../contracts/src/index.ts';
import type { DocxContentLedger } from '../../docx-core/src/content-ledger.ts';
import { classifyArticleStructure } from './article-classification.ts';
import {
  computePlacementSchedule,
  validateAndOptimizeIssueBudget,
} from './budget-optimizer.ts';
import {
  type DesignDnaProvider,
  OfflineFallbackDesignDnaProvider,
} from './design-dna-adapter.ts';
import {
  type EditorialArticleOverride,
  indexEditorialOverrides,
} from './editorial-overrides.ts';

export type { EditorialArticleOverride } from './editorial-overrides.ts';
import {
  assertOfflinePageFitHonesty,
  OfflineHeuristicPageFitAdapter,
  type PageFitMeasurementAdapter,
} from './page-fit.ts';
import {
  buildUnscheduledArticleEntry,
  CANONICAL_SECTION_ORDER,
  DEFAULT_TURKISH_SECTION_LABELS,
  orderUnscheduledEntries,
} from './whole-issue-planner-helpers.ts';

export { buildSyntheticTwentyArticleCorpus } from './synthetic-corpus.ts';
export { CANONICAL_SECTION_ORDER, DEFAULT_TURKISH_SECTION_LABELS };

export interface WholeIssuePlanningInput {
  planId: string;
  projectId: string;
  publicationId: string;
  issueTitle: string;
  issueNumber: string;
  targetPageBudget: number;
  articles: readonly StructuredArticle[];
  version?: number;
  expectedVersion?: number;
  existingPlanVersion?: number;
  updatedAt?: string;
  isSampleData?: boolean;
  targetDesignEraId?: string;
  designDnaProvider?: DesignDnaProvider;
  fallbackArchetypes?: readonly LayoutArchetype[];
  sectionConstraints?: readonly IssueSectionConstraint[];
  sectionIdByArticleId?: ReadonlyMap<string, string>;
  lockedArticles?: readonly LockedArticleConstraint[];
  /** Opt-in non-locking editorial overrides (unlocked order, custom labels, explicit archetype picks). */
  editorialOverrides?: readonly EditorialArticleOverride[];
  knownArticleIds?: ReadonlySet<string>;
  requireAllKnownArticles?: boolean;
  knownArchetypeIds?: ReadonlySet<string>;
  inspectedIdmlByFileId?: ReadonlyMap<string, IdmlInspectionReport>;
  ledgersByArticleId?: ReadonlyMap<string, DocxContentLedger>;
  pageFitAdapter?: PageFitMeasurementAdapter;
  requestedStatus?: VersionedIssuePlan['status'];
  humanApprovalGranted?: boolean;
  claimCalibratedFromDesignDna?: boolean;
  claimedEvidenceClassification?: string;
}

function assertPlanStatusAndVersionPreconditions(input: WholeIssuePlanningInput): void {
  const hasVersionConflict =
    input.expectedVersion !== undefined &&
    input.existingPlanVersion !== undefined &&
    input.expectedVersion !== input.existingPlanVersion;
  if (hasVersionConflict) {
    throw new Error(
      `SURUM_CAKISMASI (VERSION_CONFLICT): Beklenen plan sürümü (v${input.expectedVersion}) mevcut sürümle (v${input.existingPlanVersion}) uyuşmuyor.`,
    );
  }
  if (input.requestedStatus === 'native-verified') {
    throw new Error(
      'FABRICATED_NATIVE_FIT_REJECTED: Offline issue planner cannot produce a "native-verified" issue plan without authorized Adobe InDesign execution.',
    );
  }
  if (input.requestedStatus === 'approved' && !input.humanApprovalGranted) {
    throw new Error(
      'HUMAN_APPROVAL_REQUIRED_FOR_PLAN: Sayı planı açık insan onayı (humanApprovalGranted=true) olmadan "approved" durumuna geçirilemez.',
    );
  }
}

function collectValidatedInputIds(articles: readonly StructuredArticle[]): Set<string> {
  const seen = new Set<string>();
  for (const art of articles) {
    if (seen.has(art.articleId)) {
      throw new Error(
        `TEKRARLANAN_MAKALE: "${art.articleId}" makale kimliği girdi listesinde birden fazla kez tekrarlanıyor.`,
      );
    }
    seen.add(art.articleId);
  }
  return seen;
}

function assertPlanningPreconditions(input: WholeIssuePlanningInput): {
  lockedArticleById: Map<string, LockedArticleConstraint>;
  editorialOverrideById: Map<string, EditorialArticleOverride>;
  sectionConstraintById: Map<string, IssueSectionConstraint>;
} {
  assertOfflinePageFitHonesty({
    claimedEvidenceClassification: input.claimedEvidenceClassification,
    claimCalibratedFromDesignDna: input.claimCalibratedFromDesignDna,
  });
  assertPlanStatusAndVersionPreconditions(input);

  const seenInputIds = collectValidatedInputIds(input.articles);
  const lockedArticleById = new Map((input.lockedArticles ?? []).map((la) => [la.articleId, la]));
  const editorialOverrideById = indexEditorialOverrides(input.editorialOverrides, seenInputIds);
  const sectionConstraintById = new Map<string, IssueSectionConstraint>();
  for (const sc of input.sectionConstraints ?? []) {
    if (sectionConstraintById.has(sc.sectionId)) throw new Error(`DUPLICATE_SECTION_ID: ${sc.sectionId}`);
    sectionConstraintById.set(sc.sectionId, sc);
  }
  for (const articleId of input.sectionIdByArticleId?.keys() ?? []) {
    if (!seenInputIds.has(articleId)) {
      throw new Error(`UNKNOWN_SECTION_MEMBERSHIP: Section membership refers to absent article ${articleId}.`);
    }
  }
  return { lockedArticleById, editorialOverrideById, sectionConstraintById };
}

function collectUnsupportedDocxDiagnostics(
  classifications: readonly ArticleClassificationReport[],
): ConstraintDiagnostic[] {
  const unsupported: ConstraintDiagnostic[] = [];
  for (const c of classifications) {
    const hasUnsupported =
      c.refusalReasons?.some((r) => r.toLowerCase().includes('unsupported')) ||
      c.editorialRoles.some((r) => r.role === 'unsupported');
    if (hasUnsupported) {
      unsupported.push({
        code: 'UNSUPPORTED_DOCX_CONTENT',
        severity: 'warning',
        message: `DESTEKLENMEYEN_DOCX_ICERIGI: "${c.articleId}" makalesinde desteklenmeyen DOCX yapısı tespit edildi; insan incelemesi (reviewRequired=true) zorunlu kılındı.`,
        affectedArticleIds: [c.articleId],
        affectedSectionIds: [],
      });
    }
  }
  return unsupported;
}

function buildPlanArticleItems(
  scheduledPlacements: readonly PlannedArticlePlacement[],
  lockedArticleById: ReadonlyMap<string, LockedArticleConstraint>,
  sectionIdByArticleId: ReadonlyMap<string, string> | undefined,
): IssuePlanArticleItem[] {
  return scheduledPlacements.map((p) => {
    const lock = lockedArticleById.get(p.articleId);
    return {
      articleId: p.articleId,
      position: p.position,
      sectionLabel: p.sectionLabel,
      archetypeCandidates: p.archetypeCandidates,
      estimatedPages: p.estimatedPages,
      ...(lock?.targetIssueFileId !== undefined ? { targetIssueFileId: lock.targetIssueFileId } : {}),
      ...(lock?.targetStoryId !== undefined ? { targetStoryId: lock.targetStoryId } : {}),
      bindingStatus: p.bindingStatus,
      locked: p.locked,
      reviewRequired: p.reviewRequired,
      notes: p.notes,
      ...(sectionIdByArticleId?.has(p.articleId) ? { sectionId: p.sectionId } : {}),
    };
  });
}

function buildPrimaryCandidateProposal(
  primaryPlan: VersionedIssuePlan,
  primarySchedule: ReturnType<typeof computePlacementSchedule>,
  targetPageBudget: number,
): AlternativeIssuePlanProposal {
  return {
    candidateId: `${primaryPlan.planId}-primary`,
    strategy: 'primary-balanced',
    label: 'Birincil Dengeli Sayı Planı (Primary Balanced Plan)',
    explanation: `${primarySchedule.scheduledPlacements.length} makale, ${primarySchedule.sections.length} bölüm halinde sıralandı (${primarySchedule.totalMinPages}–${primarySchedule.totalMaxPages} sezgisel sayfa, hedef bütçe: ${targetPageBudget} s.).`,
    tradeoffs: [
      'Tüm sayfa tahminleri sezgiseldir (heuristic-unmeasured); yerel InDesign doğrulaması gerektirir.',
    ],
    resolvedViolationCodes: [],
    deferredArticleIds: [],
    totalMinPages: primarySchedule.totalMinPages,
    totalMaxPages: primarySchedule.totalMaxPages,
    fitsTargetBudgetAtMin: primarySchedule.totalMinPages <= targetPageBudget,
    fitsTargetBudgetAtMax: primarySchedule.totalMaxPages <= targetPageBudget,
    plan: primaryPlan,
    placements: primarySchedule.scheduledPlacements,
    sections: primarySchedule.sections,
  };
}

function buildPrimaryVersionedPlan(
  input: WholeIssuePlanningInput,
  articles: IssuePlanArticleItem[],
  sectionConstraints: readonly IssueSectionConstraint[],
): VersionedIssuePlan {
  return {
    schemaVersion: SCHEMA_VERSION,
    planId: input.planId,
    projectId: input.projectId,
    publicationId: input.publicationId,
    issueTitle: input.issueTitle,
    issueNumber: input.issueNumber,
    version: input.version ?? (input.existingPlanVersion ? input.existingPlanVersion + 1 : 1),
    updatedAt: input.updatedAt ?? '2026-10-27T00:00:00.000Z',
    status: 'proposed',
    targetPageBudget: input.targetPageBudget,
    articles,
    ...(input.sectionIdByArticleId ? { sectionConstraints: [...sectionConstraints] } : {}),
    createdBy: 'user-or-ai-proposal',
    nativeLayoutVerified: false,
    isSampleData: Boolean(input.isSampleData),
  };
}

/**
 * Deterministic Whole-Issue Planning Engine (Roadmap #32).
 */
export function planWholeIssue(input: WholeIssuePlanningInput): WholeIssuePlanningResult {
  const { lockedArticleById, editorialOverrideById, sectionConstraintById } = assertPlanningPreconditions(input);
  const sectionConstraints = input.sectionConstraints ?? [];
  const lockedArticles = input.lockedArticles ?? [];
  const designDna = input.designDnaProvider ?? new OfflineFallbackDesignDnaProvider();
  const pageFitAdapter = input.pageFitAdapter ?? new OfflineHeuristicPageFitAdapter();
  const targetEraId = input.targetDesignEraId ?? 'default-design-era';
  const editorialSectionIdsByKey = new Map<string, string>();
  const reservedSectionIds = new Set<string>(sectionConstraintById.keys());

  const classifications = input.articles.map((article) =>
    classifyArticleStructure(article, input.ledgersByArticleId?.get(article.articleId)),
  );

  const unscheduledEntries = input.articles.map((article, index) =>
    buildUnscheduledArticleEntry({
      article,
      index,
      classification: classifications[index]!,
      articleLock: lockedArticleById.get(article.articleId),
      editorialOverride: editorialOverrideById.get(article.articleId),
      editorialSectionIdsByKey,
      reservedSectionIds,
      knownArchetypeIds: input.knownArchetypeIds,
      sectionConstraints,
      sectionIdByArticleId: input.sectionIdByArticleId,
      sectionConstraintById,
      designDna,
      targetEraId,
      fallbackArchetypes: input.fallbackArchetypes,
      pageFitAdapter,
    }),
  );

  const ordered = orderUnscheduledEntries(unscheduledEntries, sectionConstraintById);
  const initialPlacements = ordered.map((e, idx) => ({ ...e.placement, position: idx + 1 }));
  const primarySchedule = computePlacementSchedule(
    initialPlacements,
    sectionConstraints,
    lockedArticles,
    Boolean(input.sectionIdByArticleId),
  );

  const planArticles = buildPlanArticleItems(
    primarySchedule.scheduledPlacements,
    lockedArticleById,
    input.sectionIdByArticleId,
  );
  const primaryPlan = buildPrimaryVersionedPlan(input, planArticles, sectionConstraints);

  const budgetReport = validateAndOptimizeIssueBudget({
    plan: primaryPlan,
    placements: primarySchedule.scheduledPlacements,
    sectionConstraints,
    sectionConstraintsUseStableIds: Boolean(input.sectionIdByArticleId),
    lockedArticles,
    knownArticleIds: input.knownArticleIds,
    requireAllKnownArticles: input.requireAllKnownArticles,
    knownArchetypeIds: input.knownArchetypeIds,
    inspectedIdmlByFileId: input.inspectedIdmlByFileId,
    designDnaProvider: designDna,
    targetDesignEraId: targetEraId,
    expectedVersion: input.expectedVersion,
    humanApprovalGranted: input.humanApprovalGranted,
  });
  budgetReport.diagnostics.push(...collectUnsupportedDocxDiagnostics(classifications));

  const primaryCandidateProposal = buildPrimaryCandidateProposal(
    primaryPlan,
    primarySchedule,
    input.targetPageBudget,
  );

  return WholeIssuePlanningResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    plan: primaryPlan,
    placements: primarySchedule.scheduledPlacements,
    sections: primarySchedule.sections,
    classifications,
    budgetReport,
    candidatePlans: [primaryCandidateProposal, ...budgetReport.alternativePlans],
    humanApprovalRequired: true,
    nativeLayoutVerified: false,
    ...(input.targetDesignEraId ? { targetDesignEraId: input.targetDesignEraId } : {}),
  });
}
