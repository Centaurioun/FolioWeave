import {
  type AlternativeIssuePlanProposal,
  type ArticleClassificationReport,
  type ConstraintDiagnostic,
  type EditorialContentRole,
  type EditorialSectionRole,
  type IdmlInspectionReport,
  type IssuePlanArticleItem,
  type IssueSectionConstraint,
  type LayoutArchetype,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  SCHEMA_VERSION,
  type StructuredArticle,
  type VersionedIssuePlan,
  VersionedIssuePlanSchema,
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
import { UNASSIGNED_ARCHETYPE_ID } from './index.ts';
import {
  assertOfflinePageFitHonesty,
  OfflineHeuristicPageFitAdapter,
  type PageFitMeasurementAdapter,
} from './page-fit.ts';
import {
  CANONICAL_SECTION_ORDER,
  DEFAULT_TURKISH_SECTION_LABELS,
} from './whole-issue-planner.ts';

export interface SavedPlanScheduleProjectionInput {
  plan: VersionedIssuePlan;
  articles: readonly StructuredArticle[];
  fallbackArchetypes?: readonly LayoutArchetype[];
  designDnaProvider?: DesignDnaProvider;
  targetDesignEraId?: string;
  knownArticleIds?: ReadonlySet<string>;
  requireAllKnownArticles?: boolean;
  knownArchetypeIds?: ReadonlySet<string>;
  inspectedIdmlByFileId?: ReadonlyMap<string, IdmlInspectionReport>;
  ledgersByArticleId?: ReadonlyMap<string, DocxContentLedger>;
  pageFitAdapter?: PageFitMeasurementAdapter;
}

function deriveTurkishSectionSlug(sectionLabel: string): string {
  const normalized = sectionLabel
    .normalize('NFC')
    .toLocaleLowerCase('tr-TR')
    .trim()
    .replace(/\s+/gu, '-')
    .replace(/[^a-z0-9çğıöşü-]/gu, '')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '');
  return normalized || 'bolum';
}

function resolveValidSectionRole(candidate: string | undefined): EditorialSectionRole {
  if (candidate && (CANONICAL_SECTION_ORDER as readonly string[]).includes(candidate)) {
    return candidate as EditorialSectionRole;
  }
  return 'general';
}

interface FallbackSectionGroup {
  sectionId: string;
  sectionLabel: string;
  sectionRole: EditorialSectionRole;
}

interface SectionAssignment {
  sectionId: string;
  sectionLabel: string;
  sectionRole: EditorialSectionRole;
}

interface PlacementSectionContext {
  hasPersistedConstraints: boolean;
  sectionConstraintById: ReadonlyMap<string, IssueSectionConstraint>;
  persistedRoleBySectionId: ReadonlyMap<string, EditorialSectionRole>;
  usedSectionIds: Set<string>;
  activeFallbackGroup: FallbackSectionGroup | null;
}

interface PlacementBuildContext {
  articleById: ReadonlyMap<string, StructuredArticle>;
  classificationsByArticleId: ReadonlyMap<string, ArticleClassificationReport>;
  archetypeById: ReadonlyMap<string, LayoutArchetype>;
  knownArchetypeIds: ReadonlySet<string> | undefined;
  pageFitAdapter: PageFitMeasurementAdapter;
  sectionContext: PlacementSectionContext;
}

function indexArticlesById(
  articles: readonly StructuredArticle[]
): Map<string, StructuredArticle> {
  const articleById = new Map<string, StructuredArticle>();
  for (const article of articles) {
    if (articleById.has(article.articleId)) {
      throw new Error(
        `TEKRARLANAN_MAKALE: "${article.articleId}" makale kimliği girdi listesinde birden fazla kez tekrarlanıyor.`
      );
    }
    articleById.set(article.articleId, article);
  }
  return articleById;
}

function indexArchetypesById(
  archetypes: readonly LayoutArchetype[] | undefined
): Map<string, LayoutArchetype> {
  const archetypeById = new Map<string, LayoutArchetype>();
  for (const archetype of archetypes ?? []) {
    archetypeById.set(archetype.archetypeId, archetype);
  }
  return archetypeById;
}

function indexSectionConstraintsById(
  sectionConstraints: readonly IssueSectionConstraint[]
): Map<string, IssueSectionConstraint> {
  const sectionConstraintById = new Map<string, IssueSectionConstraint>();
  for (const sc of sectionConstraints) {
    if (sectionConstraintById.has(sc.sectionId)) {
      throw new Error(`DUPLICATE_SECTION_ID: ${sc.sectionId}`);
    }
    sectionConstraintById.set(sc.sectionId, sc);
  }
  return sectionConstraintById;
}

function classifySavedPlanArticles(
  plan: VersionedIssuePlan,
  articleById: ReadonlyMap<string, StructuredArticle>,
  ledgersByArticleId: ReadonlyMap<string, DocxContentLedger> | undefined
): {
  classifications: ArticleClassificationReport[];
  classificationsByArticleId: Map<string, ArticleClassificationReport>;
} {
  const seenPlanArticleIds = new Set<string>();
  const classificationsByArticleId = new Map<string, ArticleClassificationReport>();
  const classifications: ArticleClassificationReport[] = [];

  for (const item of plan.articles) {
    if (seenPlanArticleIds.has(item.articleId)) {
      throw new Error(
        `TEKRARLANAN_MAKALE: "${item.articleId}" sayı planında birden fazla kez yer alıyor.`
      );
    }
    seenPlanArticleIds.add(item.articleId);

    const article = articleById.get(item.articleId);
    if (!article) {
      throw new Error(
        `BILINMEYEN_MAKALE_REFERANSI: Sayı planındaki "${item.articleId}" kimlikli makale çözümlenemedi.`
      );
    }

    const ledger = ledgersByArticleId?.get(article.articleId);
    const classification = classifyArticleStructure(article, ledger);
    classificationsByArticleId.set(article.articleId, classification);
    classifications.push(classification);
  }

  return { classifications, classificationsByArticleId };
}

function resolveConstraintSectionRole(
  constraint: IssueSectionConstraint,
  planArticles: readonly IssuePlanArticleItem[],
  classificationsByArticleId: ReadonlyMap<string, ArticleClassificationReport>
): EditorialSectionRole {
  if (!constraint.sectionRole) {
    const firstMember = planArticles.find((item) => item.sectionId === constraint.sectionId);
    const firstClassification = firstMember
      ? classificationsByArticleId.get(firstMember.articleId)
      : undefined;
    return resolveValidSectionRole(firstClassification?.sectionRole?.value ?? undefined);
  }

  const isSupportedRole = (CANONICAL_SECTION_ORDER as readonly string[]).includes(
    constraint.sectionRole
  );
  if (!isSupportedRole) {
    throw new Error(
      `INVALID_SECTION_ROLE: Section ${constraint.sectionId} has an unsupported editorial role.`
    );
  }
  return constraint.sectionRole;
}

function resolvePersistedSectionRoles(
  plan: VersionedIssuePlan,
  sectionConstraints: readonly IssueSectionConstraint[],
  classificationsByArticleId: ReadonlyMap<string, ArticleClassificationReport>
): Map<string, EditorialSectionRole> {
  const persistedRoleBySectionId = new Map<string, EditorialSectionRole>();
  for (const constraint of sectionConstraints) {
    const hasScheduledArticle = plan.articles.some((item) => item.sectionId === constraint.sectionId);
    if (!hasScheduledArticle) {
      throw new Error(
        `UNKNOWN_SECTION_MEMBERSHIP: Persisted section ${constraint.sectionId} has no scheduled article.`
      );
    }
    persistedRoleBySectionId.set(
      constraint.sectionId,
      resolveConstraintSectionRole(constraint, plan.articles, classificationsByArticleId)
    );
  }
  return persistedRoleBySectionId;
}

function validateSingleArchetypeCandidate(
  articleId: string,
  archId: string,
  knownArchetypeIds: ReadonlySet<string> | undefined,
  archetypeById: ReadonlyMap<string, LayoutArchetype>
): void {
  if (archId === UNASSIGNED_ARCHETYPE_ID) return;
  if (knownArchetypeIds && !knownArchetypeIds.has(archId)) {
    throw new Error(
      `MISSING_OR_UNSUPPORTED_ARCHETYPE: "${articleId}" için belirtilen "${archId}" arketipi kayıtlı değil.`
    );
  }
  if (archetypeById.get(archId)?.status === 'rejected') {
    throw new Error(
      `MISSING_OR_UNSUPPORTED_ARCHETYPE: "${articleId}" için belirtilen "${archId}" arketipi reddedilmiş.`
    );
  }
}

function validateItemArchetypeCandidates(
  item: IssuePlanArticleItem,
  knownArchetypeIds: ReadonlySet<string> | undefined,
  archetypeById: ReadonlyMap<string, LayoutArchetype>
): void {
  for (const archId of item.archetypeCandidates) {
    validateSingleArchetypeCandidate(item.articleId, archId, knownArchetypeIds, archetypeById);
  }
}

function allocateFallbackSectionId(
  sectionLabel: string,
  sectionRole: EditorialSectionRole,
  usedSectionIds: Set<string>
): string {
  const baseId = `sec-${sectionRole}-${deriveTurkishSectionSlug(sectionLabel)}`;
  let candidateId = baseId;
  let suffix = 2;
  while (usedSectionIds.has(candidateId)) {
    candidateId = `${baseId}-${suffix}`;
    suffix += 1;
  }
  usedSectionIds.add(candidateId);
  return candidateId;
}

function matchesFallbackGroup(
  group: FallbackSectionGroup | null,
  sectionLabel: string,
  sectionRole: EditorialSectionRole
): group is FallbackSectionGroup {
  if (!group) return false;
  return group.sectionLabel === sectionLabel && group.sectionRole === sectionRole;
}

function resolveFallbackSection(
  item: IssuePlanArticleItem,
  classification: ArticleClassificationReport,
  sectionContext: PlacementSectionContext
): SectionAssignment {
  const sectionRole = resolveValidSectionRole(classification.sectionRole?.value ?? undefined);
  const sectionLabel =
    item.sectionLabel || DEFAULT_TURKISH_SECTION_LABELS[sectionRole] || 'Genel Yazılar';

  if (matchesFallbackGroup(sectionContext.activeFallbackGroup, sectionLabel, sectionRole)) {
    return {
      sectionId: sectionContext.activeFallbackGroup.sectionId,
      sectionLabel,
      sectionRole,
    };
  }

  const sectionId = allocateFallbackSectionId(
    sectionLabel,
    sectionRole,
    sectionContext.usedSectionIds
  );
  sectionContext.activeFallbackGroup = { sectionId, sectionLabel, sectionRole };
  return { sectionId, sectionLabel, sectionRole };
}

function resolvePlacementSection(
  item: IssuePlanArticleItem,
  classification: ArticleClassificationReport,
  sectionContext: PlacementSectionContext
): SectionAssignment {
  if (!sectionContext.hasPersistedConstraints || item.sectionId === undefined) {
    return resolveFallbackSection(item, classification, sectionContext);
  }

  const constraint = sectionContext.sectionConstraintById.get(item.sectionId);
  if (!constraint) {
    throw new Error(
      `UNKNOWN_SECTION_MEMBERSHIP: Article ${item.articleId} references missing section ${item.sectionId}.`
    );
  }

  sectionContext.activeFallbackGroup = null;
  return {
    sectionId: constraint.sectionId,
    sectionLabel: constraint.sectionLabel,
    sectionRole: sectionContext.persistedRoleBySectionId.get(constraint.sectionId)!,
  };
}

function resolvePrimaryArchetype(
  item: IssuePlanArticleItem,
  archetypeById: ReadonlyMap<string, LayoutArchetype>
): LayoutArchetype | undefined {
  const primaryArchetypeId = item.archetypeCandidates[0];
  if (!primaryArchetypeId || primaryArchetypeId === UNASSIGNED_ARCHETYPE_ID) {
    return undefined;
  }
  return archetypeById.get(primaryArchetypeId);
}

function resolveEffectiveContentRole(
  classification: ArticleClassificationReport,
  article: StructuredArticle
): EditorialContentRole {
  const isClassified = classification.articleType.status === 'classified';
  if (isClassified && classification.articleType.value) {
    return classification.articleType.value as EditorialContentRole;
  }
  return article.editorialType as EditorialContentRole;
}

function buildLockedArticleConstraint(
  item: IssuePlanArticleItem,
  sectionLabel: string
): LockedArticleConstraint {
  return {
    articleId: item.articleId,
    lockedPosition: item.position,
    lockedSectionLabel: sectionLabel,
    ...(item.targetIssueFileId ? { targetIssueFileId: item.targetIssueFileId } : {}),
    ...(item.targetStoryId ? { targetStoryId: item.targetStoryId } : {}),
  };
}

function buildInitialPlacement(
  item: IssuePlanArticleItem,
  idx: number,
  context: PlacementBuildContext
): {
  placement: PlannedArticlePlacement;
  lockedArticle?: LockedArticleConstraint;
} {
  const article = context.articleById.get(item.articleId)!;
  const classification = context.classificationsByArticleId.get(item.articleId)!;

  validateItemArchetypeCandidates(item, context.knownArchetypeIds, context.archetypeById);

  const primaryArchetype = resolvePrimaryArchetype(item, context.archetypeById);
  const section = resolvePlacementSection(item, classification, context.sectionContext);
  const pageFitRecord = context.pageFitAdapter.measureArticleFit({
    articleId: article.articleId,
    contentRole: resolveEffectiveContentRole(classification, article),
    metrics: classification.manuscriptMetrics,
    archetype: primaryArchetype,
  });

  const placement: PlannedArticlePlacement = {
    articleId: item.articleId,
    position: idx + 1,
    sectionId: section.sectionId,
    sectionLabel: section.sectionLabel,
    sectionRole: section.sectionRole,
    startPageMin: 1,
    endPageMin: pageFitRecord.estimatedPages.min,
    startPageMax: 1,
    endPageMax: pageFitRecord.estimatedPages.max,
    parityPaddingBeforeMin: 0,
    estimatedPages: pageFitRecord.estimatedPages,
    pageFitRecord,
    archetypeCandidates: [...item.archetypeCandidates],
    bindingStatus: item.bindingStatus,
    locked: item.locked,
    reviewRequired: item.reviewRequired,
    noMatchDiagnostics: [],
    provenanceVerified: false,
    notes: item.notes ?? '',
  };

  const lockedArticle = item.locked
    ? buildLockedArticleConstraint(item, section.sectionLabel)
    : undefined;

  return { placement, lockedArticle };
}

function buildProjectedPlanItems(
  scheduledPlacements: readonly PlannedArticlePlacement[],
  savedItemById: ReadonlyMap<string, IssuePlanArticleItem>,
  hasPersistedConstraints: boolean
): IssuePlanArticleItem[] {
  return scheduledPlacements.map((p) => {
    const saved = savedItemById.get(p.articleId)!;
    const includeSectionId = hasPersistedConstraints && saved.sectionId !== undefined;
    return {
      articleId: p.articleId,
      position: p.position,
      sectionLabel: p.sectionLabel,
      ...(includeSectionId ? { sectionId: saved.sectionId } : {}),
      archetypeCandidates: p.archetypeCandidates,
      estimatedPages: p.estimatedPages,
      ...(saved.targetIssueFileId !== undefined ? { targetIssueFileId: saved.targetIssueFileId } : {}),
      ...(saved.targetStoryId !== undefined ? { targetStoryId: saved.targetStoryId } : {}),
      bindingStatus: p.bindingStatus,
      locked: p.locked,
      reviewRequired: p.reviewRequired,
      ...(saved.notes !== undefined ? { notes: saved.notes } : {}),
    };
  });
}

function hasUnsupportedDocxStructure(classification: ArticleClassificationReport): boolean {
  const hasUnsupportedRefusal =
    classification.refusalReasons?.some((r) => r.toLowerCase().includes('unsupported')) ?? false;
  if (hasUnsupportedRefusal) return true;
  return classification.editorialRoles.some((r) => r.role === 'unsupported');
}

function collectUnsupportedDocxDiagnostics(
  classifications: readonly ArticleClassificationReport[]
): ConstraintDiagnostic[] {
  const diagnostics: ConstraintDiagnostic[] = [];
  for (const c of classifications) {
    if (!hasUnsupportedDocxStructure(c)) continue;
    diagnostics.push({
      code: 'UNSUPPORTED_DOCX_CONTENT',
      severity: 'warning',
      message: `DESTEKLENMEYEN_DOCX_ICERIGI: "${c.articleId}" makalesinde desteklenmeyen DOCX yapısı tespit edildi; insan incelemesi (reviewRequired=true) zorunlu kılındı.`,
      affectedArticleIds: [c.articleId],
      affectedSectionIds: [],
    });
  }
  return diagnostics;
}

function buildPrimaryCandidateProposal(
  projectedPlan: VersionedIssuePlan,
  primarySchedule: ReturnType<typeof computePlacementSchedule>,
  targetPageBudget: number
): AlternativeIssuePlanProposal {
  return {
    candidateId: `${projectedPlan.planId}-primary`,
    strategy: 'primary-balanced',
    label: 'Kaydedilmiş Sayı Planı Projeksiyonu (Saved Plan Projection)',
    explanation: `${primarySchedule.scheduledPlacements.length} makale, ${primarySchedule.sections.length} bölüm halinde kaydedilmiş editoryal sıraya göre projelendirildi (${primarySchedule.totalMinPages}–${primarySchedule.totalMaxPages} sezgisel sayfa, hedef bütçe: ${targetPageBudget} s.).`,
    tradeoffs: [
      'Tüm sayfa tahminleri sezgiseldir (heuristic-unmeasured); yerel InDesign doğrulaması gerektirir.',
    ],
    resolvedViolationCodes: [],
    deferredArticleIds: [],
    totalMinPages: primarySchedule.totalMinPages,
    totalMaxPages: primarySchedule.totalMaxPages,
    fitsTargetBudgetAtMin: primarySchedule.totalMinPages <= targetPageBudget,
    fitsTargetBudgetAtMax: primarySchedule.totalMaxPages <= targetPageBudget,
    plan: projectedPlan,
    placements: primarySchedule.scheduledPlacements,
    sections: primarySchedule.sections,
  };
}

function buildInitialPlacementsAndLocks(
  plan: VersionedIssuePlan,
  context: PlacementBuildContext
): {
  initialPlacements: PlannedArticlePlacement[];
  lockedArticles: LockedArticleConstraint[];
} {
  const initialPlacements: PlannedArticlePlacement[] = [];
  const lockedArticles: LockedArticleConstraint[] = [];
  for (let idx = 0; idx < plan.articles.length; idx++) {
    const built = buildInitialPlacement(plan.articles[idx], idx, context);
    initialPlacements.push(built.placement);
    if (built.lockedArticle) lockedArticles.push(built.lockedArticle);
  }
  return { initialPlacements, lockedArticles };
}

function buildProjectedPlan(
  plan: VersionedIssuePlan,
  scheduledPlacements: readonly PlannedArticlePlacement[],
  sectionConstraints: readonly IssueSectionConstraint[],
  hasPersistedConstraints: boolean
): VersionedIssuePlan {
  const savedItemById = new Map<string, IssuePlanArticleItem>(
    plan.articles.map((item) => [item.articleId, item])
  );
  return {
    ...plan,
    schemaVersion: SCHEMA_VERSION,
    status: 'proposed',
    articles: buildProjectedPlanItems(scheduledPlacements, savedItemById, hasPersistedConstraints),
    ...(hasPersistedConstraints ? { sectionConstraints: [...sectionConstraints] } : {}),
    nativeLayoutVerified: false,
  };
}

interface EvaluateProjectedPlanBudgetParams {
  input: SavedPlanScheduleProjectionInput;
  plan: VersionedIssuePlan;
  projectedPlan: VersionedIssuePlan;
  primarySchedule: ReturnType<typeof computePlacementSchedule>;
  sectionConstraints: readonly IssueSectionConstraint[];
  hasPersistedConstraints: boolean;
  lockedArticles: readonly LockedArticleConstraint[];
  classifications: readonly ArticleClassificationReport[];
}

function evaluateProjectedPlanBudget(params: EvaluateProjectedPlanBudgetParams) {
  const {
    input,
    plan,
    projectedPlan,
    primarySchedule,
    sectionConstraints,
    hasPersistedConstraints,
    lockedArticles,
    classifications,
  } = params;
  const designDna = input.designDnaProvider ?? new OfflineFallbackDesignDnaProvider();
  const targetEraId = input.targetDesignEraId ?? 'default-design-era';
  const budgetReport = validateAndOptimizeIssueBudget({
    plan: projectedPlan,
    placements: primarySchedule.scheduledPlacements,
    sectionConstraints,
    sectionConstraintsUseStableIds: hasPersistedConstraints,
    lockedArticles,
    knownArticleIds: input.knownArticleIds,
    requireAllKnownArticles: input.requireAllKnownArticles,
    knownArchetypeIds: input.knownArchetypeIds,
    inspectedIdmlByFileId: input.inspectedIdmlByFileId,
    designDnaProvider: designDna,
    targetDesignEraId: targetEraId,
    expectedVersion: plan.version,
    humanApprovalGranted: plan.status === 'approved',
  });
  const unsupportedDiagnostics = collectUnsupportedDocxDiagnostics(classifications);
  if (unsupportedDiagnostics.length > 0) {
    budgetReport.diagnostics.push(...unsupportedDiagnostics);
  }
  return budgetReport;
}

function prepareSavedPlanProjectionContext(
  plan: VersionedIssuePlan,
  input: SavedPlanScheduleProjectionInput
) {
  const pageFitAdapter = input.pageFitAdapter ?? new OfflineHeuristicPageFitAdapter();
  const articleById = indexArticlesById(input.articles);
  const archetypeById = indexArchetypesById(input.fallbackArchetypes);
  const sectionConstraints = plan.sectionConstraints ?? [];
  const hasPersistedConstraints = sectionConstraints.length > 0;
  const sectionConstraintById = indexSectionConstraintsById(sectionConstraints);
  const { classifications, classificationsByArticleId } = classifySavedPlanArticles(
    plan,
    articleById,
    input.ledgersByArticleId
  );
  const persistedRoleBySectionId = resolvePersistedSectionRoles(
    plan,
    sectionConstraints,
    classificationsByArticleId
  );

  return {
    sectionConstraints,
    hasPersistedConstraints,
    classifications,
    placementContext: {
      articleById,
      classificationsByArticleId,
      archetypeById,
      knownArchetypeIds: input.knownArchetypeIds,
      pageFitAdapter,
      sectionContext: {
        hasPersistedConstraints,
        sectionConstraintById,
        persistedRoleBySectionId,
        usedSectionIds: new Set<string>(sectionConstraintById.keys()),
        activeFallbackGroup: null,
      },
    } satisfies PlacementBuildContext,
  };
}

/**
 * Deterministically projects a WholeIssuePlanningResult from an already-saved
 * VersionedIssuePlan without re-sorting unlocked articles or regenerating
 * archetype candidates. Recomputes heuristic page fit from each validated DOCX
 * article and its saved primary archetype so tampered/stale saved ranges are
 * caught downstream by schedule consistency checks.
 */
export function projectWholeIssueScheduleFromPlan(
  input: SavedPlanScheduleProjectionInput
): WholeIssuePlanningResult {
  const plan = VersionedIssuePlanSchema.parse(input.plan);
  assertOfflinePageFitHonesty({ nativeLayoutVerified: plan.nativeLayoutVerified });
  if (plan.articles.length === 0) {
    throw new Error('EMPTY_ISSUE_PLAN: Saved issue plan contains no articles to project.');
  }

  const { sectionConstraints, hasPersistedConstraints, classifications, placementContext } =
    prepareSavedPlanProjectionContext(plan, input);
  const { initialPlacements, lockedArticles } = buildInitialPlacementsAndLocks(
    plan,
    placementContext
  );
  const primarySchedule = computePlacementSchedule(
    initialPlacements,
    sectionConstraints,
    lockedArticles,
    hasPersistedConstraints
  );
  const projectedPlan = buildProjectedPlan(
    plan,
    primarySchedule.scheduledPlacements,
    sectionConstraints,
    hasPersistedConstraints
  );
  const budgetReport = evaluateProjectedPlanBudget({
    input,
    plan,
    projectedPlan,
    primarySchedule,
    sectionConstraints,
    hasPersistedConstraints,
    lockedArticles,
    classifications,
  });
  const primaryCandidateProposal = buildPrimaryCandidateProposal(
    projectedPlan,
    primarySchedule,
    plan.targetPageBudget
  );

  return WholeIssuePlanningResultSchema.parse({
    schemaVersion: SCHEMA_VERSION,
    plan: projectedPlan,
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
