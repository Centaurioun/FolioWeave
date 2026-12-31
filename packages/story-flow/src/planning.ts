import {
  canonicalizeIssueCompositionProposal,
  digestIssueCompositionProposal,
  IdmlInspectionReportSchema,
  IssueSectionConstraintSchema,
  LockedArticleConstraintSchema,
  StoryContinuationAlternativeSchema,
  StoryContinuationPlanningResultSchema,
  SCHEMA_VERSION,
  StructuredArticleSchema,
  VersionedIssuePlanSchema,
  WholeIssuePlanningResultSchema,
  type BudgetValidationAndOptimizationReport,
  type HeuristicOversetRisk,
  type IdmlInspectionReport,
  type IssueSectionConstraint,
  type LockedArticleConstraint,
  type PlannedArticlePlacement,
  type StructuredArticle,
  type StoryContinuationAlternative,
  type StoryContinuationDiagnostic,
  type StoryContinuationPlanningResult,
  type VersionedIssuePlan,
  type WholeIssuePlanningResult,
} from '../../contracts/src/index.ts';
import { analyzeStoryFlows } from './graph.ts';

export type { StoryContinuationAlternative, StoryContinuationDiagnostic, StoryContinuationPlanningResult, StoryFlowFitEvidence } from '../../contracts/src/index.ts';
export type StoryContinuationDiagnosticCode = StoryContinuationDiagnostic['code'];

export type IssueBudgetValidator = (input: {
  plan: VersionedIssuePlan;
  placements: readonly PlannedArticlePlacement[];
  sectionConstraints?: readonly IssueSectionConstraint[];
  sectionConstraintsUseStableIds?: boolean;
  lockedArticles?: readonly LockedArticleConstraint[];
  expectedVersion?: number;
  humanApprovalGranted?: boolean;
}) => BudgetValidationAndOptimizationReport;

export interface StoryContinuationPlanningInput {
  report: IdmlInspectionReport;
  article: StructuredArticle;
  expectedArticleSha256: string;
  plan: VersionedIssuePlan;
  expectedPlanDigest: string;
  expectedPlanVersion: number;
  expectedSourceIdmlSha256: string;
  expectedTargetStoryId: string;
  wholeIssueResult?: WholeIssuePlanningResult;
  sectionConstraints?: readonly IssueSectionConstraint[];
  lockedArticles?: readonly LockedArticleConstraint[];
  /**
   * Injected issue-budget validator (e.g. `validateAndOptimizeIssueBudget` from `@folioweave/issue-planner`)
   * required whenever `wholeIssueResult` is provided so `story-flow` stays decoupled from `issue-planner`.
   */
  validateIssueBudget?: IssueBudgetValidator;
}

const unknownMeasurements = [
  'Font and glyph metrics', 'InDesign composition/reflow', 'Actual overset', 'Native frame capacity',
];

function scheduleConsistencyIssues(plan: VersionedIssuePlan, result: WholeIssuePlanningResult): string[] {
  const issues: string[] = [];
  const plannedById = new Map<string, VersionedIssuePlan['articles'][number]>();
  for (const planned of plan.articles) {
    if (plannedById.has(planned.articleId)) issues.push(`Issue plan repeats article ${planned.articleId}.`);
    plannedById.set(planned.articleId, planned);
  }

  const placementById = new Map<string, WholeIssuePlanningResult['placements'][number]>();
  const groups = new Map<string, WholeIssuePlanningResult['placements']>();
  for (const placement of result.placements) {
    const planned = plannedById.get(placement.articleId);
    if (placementById.has(placement.articleId)) issues.push(`Schedule repeats placement for ${placement.articleId}.`);
    placementById.set(placement.articleId, placement);
    if (!planned) {
      issues.push(`Schedule placement ${placement.articleId} is absent from the current issue plan.`);
      continue;
    }
    if (placement.position !== planned.position) issues.push(`Placement order for ${placement.articleId} differs from the current issue plan.`);
    if (placement.sectionLabel !== planned.sectionLabel && !(plan.sectionConstraints?.length && planned.sectionId === undefined)) {
      issues.push(`Section assignment for ${placement.articleId} differs from the current issue plan.`);
    }
    if (planned.sectionId !== undefined && placement.sectionId !== planned.sectionId) issues.push(`Stable section identity for ${placement.articleId} differs from the current issue plan.`);
    if (placement.locked !== planned.locked) issues.push(`Lock state for ${placement.articleId} differs from the current issue plan.`);
    if (placement.archetypeCandidates.length !== planned.archetypeCandidates.length ||
        placement.archetypeCandidates.some((candidate, index) => candidate !== planned.archetypeCandidates[index])) {
      issues.push(`Archetype candidates for ${placement.articleId} differ from the current issue plan.`);
    }
    const range = (value: { min: number; max: number; source: string }) => `${value.min}:${value.max}:${value.source}`;
    if (range(placement.estimatedPages) !== range(planned.estimatedPages)) {
      issues.push(`Scheduled heuristic page range for ${placement.articleId} differs between plan and placement.`);
    }
    // pageFitRecord is the content-fit estimate; the scheduled range can legitimately
    // be replaced by an explicit fixedPageCount constraint in the existing optimizer.
    if (placement.endPageMin - placement.startPageMin + 1 !== placement.estimatedPages.min ||
        placement.endPageMax - placement.startPageMax + 1 !== placement.estimatedPages.max ||
        placement.startPageMax < placement.startPageMin || placement.endPageMax < placement.endPageMin) {
      issues.push(`Scheduled page intervals for ${placement.articleId} disagree with its heuristic range.`);
    }
    const sectionPlacements = groups.get(placement.sectionId) ?? [];
    sectionPlacements.push(placement);
    groups.set(placement.sectionId, sectionPlacements);
  }
  for (const planned of plan.articles) {
    if (!placementById.has(planned.articleId)) issues.push(`Current issue-plan article ${planned.articleId} has no scheduled placement.`);
  }
  if (result.placements.length !== plan.articles.length) issues.push('Schedule placement count differs from the current issue plan.');
  for (let index = 1; index < result.placements.length; index++) {
    const previous = result.placements[index - 1];
    const current = result.placements[index];
    if (current.startPageMin <= previous.endPageMin || current.startPageMax <= previous.endPageMax) {
      issues.push(`Schedule page intervals overlap or reverse between ${previous.articleId} and ${current.articleId}.`);
    }
  }

  const sectionsById = new Map<string, WholeIssuePlanningResult['sections'][number]>();
  for (const section of result.sections) {
    if (sectionsById.has(section.sectionId)) issues.push(`Section summary repeats ${section.sectionId}.`);
    sectionsById.set(section.sectionId, section);
  }
  if (sectionsById.size !== groups.size) issues.push('Section summaries do not cover exactly the scheduled section groups.');
  const sectionOrder = [...groups.keys()];
  if (result.sections.length !== sectionOrder.length || result.sections.some((section, index) => section.sectionId !== sectionOrder[index])) {
    issues.push('Section summary order differs from the first-occurrence order in scheduled placements.');
  }
  for (const [sectionId, placements] of groups) {
    const section = sectionsById.get(sectionId);
    if (!section) {
      issues.push(`Section ${sectionId} has placements but no summary.`);
      continue;
    }
    const first = placements[0];
    const last = placements[placements.length - 1];
    const minPages = placements.reduce((sum, placement) => sum + placement.estimatedPages.min, 0);
    const maxPages = placements.reduce((sum, placement) => sum + placement.estimatedPages.max, 0);
    const effectiveMin = Math.max(minPages, section.fixedPageCount ?? 0);
    const effectiveMax = Math.max(maxPages, section.fixedPageCount ?? 0);
    const expectedEndMin = first.startPageMin + effectiveMin - 1;
    const expectedEndMax = Math.max(last.endPageMax, first.startPageMax + effectiveMax - 1);
    if (section.sectionLabel !== first.sectionLabel || section.sectionRole !== first.sectionRole ||
        placements.some((placement) => placement.sectionLabel !== section.sectionLabel || placement.sectionRole !== section.sectionRole)) {
      issues.push(`Section ${sectionId} identity conflicts with its placements.`);
    }
    if (section.articleIds.length !== placements.length || section.articleIds.some((articleId, index) => articleId !== placements[index].articleId)) {
      issues.push(`Section ${sectionId} article membership/order conflicts with its placements.`);
    }
    if (section.startPageMin !== first.startPageMin || section.startPageMax !== first.startPageMax ||
        section.endPageMin !== expectedEndMin || section.endPageMax !== expectedEndMax ||
        section.estimatedMinPages !== effectiveMin || section.estimatedMaxPages !== effectiveMax ||
        section.parityPaddingPages !== placements.reduce((sum, placement) => sum + placement.parityPaddingBeforeMin, 0)) {
      issues.push(`Section ${sectionId} page summary conflicts with its placements.`);
    }
    if ((section.minPageBudget !== undefined && section.estimatedMinPages < section.minPageBudget) ||
        (section.maxPageBudget !== undefined && section.estimatedMaxPages > section.maxPageBudget) ||
        (section.minPageBudget !== undefined && section.maxPageBudget !== undefined && section.minPageBudget > section.maxPageBudget)) {
      issues.push(`Section ${sectionId} page range conflicts with its reported page-budget constraints.`);
    }
    if ((section.lockedStartPage !== undefined && section.lockedStartPage !== first.startPageMin) ||
        (section.startPageParity === 'recto' && first.startPageMin % 2 !== 1) ||
        (section.startPageParity === 'verso' && first.startPageMin % 2 !== 0)) {
      issues.push(`Section ${sectionId} start-page lock/parity conflicts with its first placement.`);
    }
  }

  if (plan.sectionConstraints?.length) {
    for (const constraint of plan.sectionConstraints) {
      const summary = sectionsById.get(constraint.sectionId);
      if (!summary) {
        issues.push(`Persisted section ${constraint.sectionId} is absent from the recomputed schedule.`);
        continue;
      }
      if (summary.sectionLabel !== constraint.sectionLabel ||
          (constraint.sectionRole !== undefined && summary.sectionRole !== constraint.sectionRole) ||
          (constraint.orderIndex !== undefined && summary.orderIndex !== constraint.orderIndex) ||
          summary.locked !== Boolean(constraint.locked) ||
          summary.lockedStartPage !== constraint.lockedStartPage ||
          summary.startPageParity !== (constraint.startPageParity ?? 'any') ||
          summary.fixedPageCount !== constraint.fixedPageCount ||
          summary.minPageBudget !== constraint.minPageBudget ||
          summary.maxPageBudget !== constraint.maxPageBudget) {
        issues.push(`Recomputed schedule for persisted section ${constraint.sectionId} does not preserve its exact constraints.`);
      }
    }
  }

  const totalMinPages = result.sections.reduce((maximum, section) => Math.max(maximum, section.endPageMin), 0);
  const totalMaxPages = result.sections.reduce((maximum, section) => Math.max(maximum, section.endPageMax), 0);
  const totalParityPadding = result.placements.reduce((sum, placement) => sum + placement.parityPaddingBeforeMin, 0);
  const budget = result.budgetReport;
  if (budget.targetPageBudget !== plan.targetPageBudget || budget.totalMinPages !== totalMinPages ||
      budget.totalMaxPages !== totalMaxPages || budget.totalParityPaddingPages !== totalParityPadding ||
      budget.remainingMinBudgetPages !== plan.targetPageBudget - totalMinPages ||
      budget.remainingMaxBudgetPages !== plan.targetPageBudget - totalMaxPages) {
    issues.push('Whole-issue budget totals do not reconcile with the validated placement and section schedule.');
  }
  return issues;
}

function mergeSectionConstraints(
  existing: IssueSectionConstraint,
  incoming: IssueSectionConstraint,
): { merged: IssueSectionConstraint; conflicts: string[] } {
  const conflicts: string[] = [];
  if (existing.sectionLabel !== incoming.sectionLabel || (existing.sectionRole && incoming.sectionRole && existing.sectionRole !== incoming.sectionRole) ||
      (existing.orderIndex !== undefined && incoming.orderIndex !== undefined && existing.orderIndex !== incoming.orderIndex) ||
      (existing.lockedStartPage !== undefined && incoming.lockedStartPage !== undefined && existing.lockedStartPage !== incoming.lockedStartPage) ||
      (existing.fixedPageCount !== undefined && incoming.fixedPageCount !== undefined && existing.fixedPageCount !== incoming.fixedPageCount) ||
      (existing.startPageParity !== undefined && existing.startPageParity !== 'any' && incoming.startPageParity !== undefined && incoming.startPageParity !== 'any' && existing.startPageParity !== incoming.startPageParity)) {
    conflicts.push('Caller section constraints conflict with the existing whole-issue schedule.');
  }
  const minPageBudget = Math.max(existing.minPageBudget ?? 0, incoming.minPageBudget ?? 0) || undefined;
  const maxPageBudget = Math.min(existing.maxPageBudget ?? Number.POSITIVE_INFINITY, incoming.maxPageBudget ?? Number.POSITIVE_INFINITY);
  if (minPageBudget !== undefined && maxPageBudget !== Number.POSITIVE_INFINITY && minPageBudget > maxPageBudget) {
    conflicts.push('Merged section minimum exceeds its maximum page budget.');
  }
  return {
    merged: {
      sectionId: existing.sectionId,
      sectionLabel: existing.sectionLabel,
      ...(existing.sectionRole ?? incoming.sectionRole ? { sectionRole: existing.sectionRole ?? incoming.sectionRole } : {}),
      ...(existing.orderIndex ?? incoming.orderIndex !== undefined ? { orderIndex: existing.orderIndex ?? incoming.orderIndex } : {}),
      locked: Boolean(existing.locked || incoming.locked),
      ...(existing.lockedStartPage ?? incoming.lockedStartPage !== undefined ? { lockedStartPage: existing.lockedStartPage ?? incoming.lockedStartPage } : {}),
      startPageParity: existing.startPageParity === 'any' || existing.startPageParity === undefined
        ? incoming.startPageParity ?? existing.startPageParity ?? 'any'
        : existing.startPageParity,
      ...(existing.fixedPageCount ?? incoming.fixedPageCount !== undefined ? { fixedPageCount: existing.fixedPageCount ?? incoming.fixedPageCount } : {}),
      ...(minPageBudget !== undefined ? { minPageBudget } : {}),
      ...(maxPageBudget !== Number.POSITIVE_INFINITY ? { maxPageBudget } : {}),
    },
    conflicts,
  };
}

function evaluateWholeIssueContinuationBudget(params: {
  wholeIssueResult: WholeIssuePlanningResult;
  plan: VersionedIssuePlan;
  articleId: string;
  expectedPlanVersion: number;
  effectiveSectionConstraints: readonly IssueSectionConstraint[];
  effectiveLockedArticles: readonly LockedArticleConstraint[];
  validateIssueBudget?: IssueBudgetValidator;
  fail: (code: StoryContinuationDiagnosticCode, message: string) => void;
}): number | undefined {
  const placement = params.wholeIssueResult.placements.find((candidate) => candidate.articleId === params.articleId);
  if (!placement) {
    params.fail('article-not-in-plan', 'The whole-issue placement schedule has no placement for this article.');
    return undefined;
  }
  if (!params.validateIssueBudget) {
    params.fail('optimizer-infeasible', 'Whole-issue budget validation callback is required to evaluate continuation against a whole-issue schedule.');
    return undefined;
  }
  const updatedRange = {
    min: placement.estimatedPages.min + 1,
    max: placement.estimatedPages.max + 1,
    source: 'heuristic-unmeasured' as const,
    rationale: 'Hypothetical continuation page added for budget analysis; no fit was measured.',
  };
  const placements = params.wholeIssueResult.placements.map((candidate) =>
    candidate.articleId === params.articleId
      ? { ...candidate, estimatedPages: updatedRange, pageFitRecord: { ...candidate.pageFitRecord, estimatedPages: updatedRange, rationale: 'Hypothetical continuation page; native fit remains unmeasured.' } }
      : candidate,
  );
  const budgetReport = params.validateIssueBudget({
    plan: params.plan,
    placements,
    sectionConstraints: params.effectiveSectionConstraints,
    sectionConstraintsUseStableIds: Boolean(params.plan.sectionConstraints?.length),
    lockedArticles: params.effectiveLockedArticles,
    expectedVersion: params.expectedPlanVersion,
    humanApprovalGranted: params.plan.status === 'approved',
  });
  if (!budgetReport.feasible) {
    params.fail('optimizer-infeasible', 'Existing whole-issue budget optimization reports a hard constraint conflict for the continuation scenario.');
  }
  return budgetReport.totalMaxPages;
}

/**
 * Produce at most two read-only alternatives. New frame/page slots are hypothetical labels,
 * never source identities. The function does not create edit operations or mutate the plan.
 */
export async function planStoryContinuation(input: StoryContinuationPlanningInput): Promise<StoryContinuationPlanningResult> {
  const report = IdmlInspectionReportSchema.parse(input.report);
  const article = StructuredArticleSchema.parse(input.article);
  const plan = VersionedIssuePlanSchema.parse(input.plan);
  const wholeIssueResult = input.wholeIssueResult ? WholeIssuePlanningResultSchema.parse(input.wholeIssueResult) : undefined;
  const suppliedSectionConstraints = (input.sectionConstraints ?? []).map((constraint) => IssueSectionConstraintSchema.parse(constraint));
  const suppliedLockedArticles = (input.lockedArticles ?? []).map((constraint) => LockedArticleConstraintSchema.parse(constraint));
  const sourcePlanDigest = await digestIssueCompositionProposal(plan);
  const diagnostics: StoryContinuationDiagnostic[] = [];
  const item = plan.articles.find((candidate) => candidate.articleId === article.articleId);
  const fail = (code: StoryContinuationDiagnosticCode, message: string) => diagnostics.push({ code, message });
  const sectionConstraintMap = new Map<string, IssueSectionConstraint>();
  for (const summary of wholeIssueResult?.sections ?? []) {
    sectionConstraintMap.set(summary.sectionId, {
      sectionId: summary.sectionId,
      sectionLabel: summary.sectionLabel,
      sectionRole: summary.sectionRole,
      orderIndex: summary.orderIndex,
      locked: summary.locked,
      ...(summary.lockedStartPage !== undefined ? { lockedStartPage: summary.lockedStartPage } : {}),
      startPageParity: summary.startPageParity,
      ...(summary.fixedPageCount !== undefined ? { fixedPageCount: summary.fixedPageCount } : {}),
      ...(summary.minPageBudget !== undefined ? { minPageBudget: summary.minPageBudget } : {}),
      ...(summary.maxPageBudget !== undefined ? { maxPageBudget: summary.maxPageBudget } : {}),
    });
  }
  for (const constraint of suppliedSectionConstraints) {
    const existing = sectionConstraintMap.get(constraint.sectionId);
    if (!existing) {
      if (wholeIssueResult) fail('section-constraint-conflict', `Section ${constraint.sectionId} is absent from the supplied whole-issue schedule.`);
      sectionConstraintMap.set(constraint.sectionId, constraint);
    } else {
      const { merged, conflicts } = mergeSectionConstraints(existing, constraint);
      sectionConstraintMap.set(constraint.sectionId, merged);
      for (const conflict of conflicts) fail('section-constraint-conflict', conflict);
    }
  }
  const effectiveSectionConstraints = [...sectionConstraintMap.values()];
  const lockedArticleMap = new Map<string, LockedArticleConstraint>();
  for (const placement of wholeIssueResult?.placements.filter((item) => item.locked) ?? []) {
    lockedArticleMap.set(placement.articleId, {
      articleId: placement.articleId,
      lockedPosition: placement.position,
      lockedStartPage: placement.startPageMin,
      lockedSectionLabel: placement.sectionLabel,
    });
  }
  for (const constraint of suppliedLockedArticles) {
    lockedArticleMap.set(constraint.articleId, { ...lockedArticleMap.get(constraint.articleId), ...constraint });
  }
  const effectiveLockedArticles = [...lockedArticleMap.values()];

  if (input.expectedPlanVersion !== plan.version) fail('stale-plan-version', `Expected plan v${input.expectedPlanVersion}, received v${plan.version}.`);
  if (input.expectedPlanDigest !== sourcePlanDigest) fail('plan-digest-mismatch', 'The current issue-plan content differs from the expected proposal source.');
  if (wholeIssueResult && (wholeIssueResult.plan.planId !== plan.planId || wholeIssueResult.plan.version !== plan.version)) {
    fail('stale-plan-version', 'The whole-issue schedule does not match the supplied issue plan identity/version.');
  }
  if (wholeIssueResult) {
    const scheduledPlanDigest = await digestIssueCompositionProposal(wholeIssueResult.plan);
    if (scheduledPlanDigest !== sourcePlanDigest) {
      fail('whole-issue-schedule-mismatch', 'The embedded schedule plan content differs from the current issue plan. Recompute the whole-issue schedule.');
    }
    for (const issue of scheduleConsistencyIssues(plan, wholeIssueResult)) {
      fail('whole-issue-schedule-mismatch', `${issue} Recompute the whole-issue schedule.`);
    }
    if (!wholeIssueResult.budgetReport.valid || !wholeIssueResult.budgetReport.feasible) {
      fail('optimizer-infeasible', 'The supplied whole-issue schedule is already invalid or infeasible; resolve its constraints before proposing continuation.');
    }
  }
  if (!/^[a-f0-9]{64}$/i.test(report.sha256) || input.expectedSourceIdmlSha256 !== report.sha256) fail('source-hash-mismatch', 'The current IDML SHA-256 is invalid or differs from the proposal source identity.');
  if (!/^[a-f0-9]{64}$/i.test(article.sourceSha256) || input.expectedArticleSha256 !== article.sourceSha256) fail('article-hash-mismatch', 'The current article source SHA-256 is invalid or differs from the proposal identity.');
  if (!item) fail('article-not-in-plan', `Article ${article.articleId} is absent from the issue plan.`);
  if (item && (item.bindingStatus !== 'confirmed' || item.targetIssueFileId !== report.fileId || !item.targetStoryId)) {
    fail('unconfirmed-story-binding', 'Continuation requires a confirmed article-to-Story binding in this IDML source.');
  }
  if (item?.targetStoryId !== input.expectedTargetStoryId) fail('story-binding-mismatch', 'The current plan Story binding differs from the expected proposal target.');
  const unsupportedBlocks = article.lossAccounting.unsupportedBlocks > 0 || article.segments.some((segment) => segment.role === 'unsupported' || segment.preservationStatus === 'unsupported');
  if (unsupportedBlocks) fail('unsupported-docx-content', 'Unsupported DOCX content prevents a safe continuation proposal.');
  const flow = item?.targetStoryId ? analyzeStoryFlows(report).find((candidate) => candidate.storyId === item.targetStoryId) : undefined;
  if (!flow || flow.status !== 'verified-structural-chain') fail('story-flow-not-verified', 'A single active, visible, reciprocal, source-grounded Story chain is required.');
  const lock = effectiveLockedArticles.find((candidate) => candidate.articleId === article.articleId);
  if (item?.locked || lock) fail('locked-article', 'The article placement is locked; adding continuation capacity would alter that placement.');
  const section = item?.sectionId !== undefined
    ? effectiveSectionConstraints.find((candidate) => candidate.sectionId === item.sectionId)
    : plan.sectionConstraints?.length
      ? undefined
      : effectiveSectionConstraints.find((candidate) => candidate.sectionLabel === item?.sectionLabel || candidate.sectionId === item?.sectionLabel);
  if (section?.locked || (section?.fixedPageCount !== undefined && section.fixedPageCount > 0)) {
    fail('locked-section', 'The article section has a hard lock or fixed page count that prevents adding a continuation page.');
  }
  if (section?.maxPageBudget !== undefined) {
    const sectionMaximum = plan.articles.filter((planned) => planned.sectionId !== undefined
      ? planned.sectionId === section.sectionId
      : planned.sectionLabel === section.sectionLabel)
      .reduce((sum, planned) => sum + planned.estimatedPages.max, 0);
    if (sectionMaximum + 1 > section.maxPageBudget) fail('section-budget-exceeded', 'Adding a continuation page exceeds the section maximum page budget.');
  }
  const hasRhythmConstraints = effectiveSectionConstraints.some((candidate) =>
    Boolean(candidate.startPageParity && candidate.startPageParity !== 'any') || candidate.lockedStartPage !== undefined || candidate.locked ||
    candidate.fixedPageCount !== undefined || candidate.minPageBudget !== undefined || candidate.maxPageBudget !== undefined,
  );
  if (hasRhythmConstraints && !wholeIssueResult) fail('whole-issue-schedule-required', 'Section parity and locks require the existing whole-issue schedule to evaluate downstream page rhythm.');

  const baselineTotalMaxPages = wholeIssueResult?.budgetReport.totalMaxPages ??
    plan.articles.reduce((sum, planned) => sum + planned.estimatedPages.max, 0);
  let continuationTotalMaxPages = baselineTotalMaxPages + 1;
  const targetPageBudget = plan.targetPageBudget;
  if (continuationTotalMaxPages > targetPageBudget) fail('page-budget-exhausted', 'Adding one hypothetical continuation page exceeds the issue page budget at the heuristic maximum.');

  if (wholeIssueResult && flow && item && diagnostics.length === 0) {
    const evaluatedTotalMaxPages = evaluateWholeIssueContinuationBudget({
      wholeIssueResult,
      plan,
      articleId: article.articleId,
      expectedPlanVersion: input.expectedPlanVersion,
      effectiveSectionConstraints,
      effectiveLockedArticles,
      validateIssueBudget: input.validateIssueBudget,
      fail,
    });
    if (evaluatedTotalMaxPages !== undefined) {
      continuationTotalMaxPages = evaluatedTotalMaxPages;
    }
  }

  const base: Omit<StoryContinuationAlternative, 'proposalId' | 'rank' | 'kind' | 'proposedStructure' | 'budgetImpact' | 'fitEvidence' | 'nativeVerificationRequired' | 'rationale'> = {
    schemaVersion: SCHEMA_VERSION,
    articleId: article.articleId,
    sourceArticleSha256: article.sourceSha256,
    sourcePlanId: plan.planId,
    sourcePlanVersion: plan.version,
    sourcePlanDigest,
    sourceIdmlSha256: report.sha256,
    targetStoryId: item?.targetStoryId ?? '',
    observedStructure: {
      frameIds: flow?.orderedFrameIds ?? [],
      pageIds: flow?.pageIds ?? [],
      spreadIds: flow?.spreadIds ?? [],
      pageAssignmentStatus: flow?.pageAssignmentStatus ?? 'unavailable',
      geometryEvidenceStatus: flow?.geometryEvidenceStatus ?? 'unavailable',
    },
    oversetRisk: flow && item && flow.pageIds.length > 0
      ? item.estimatedPages.min > flow.pageIds.length ? 'high-heuristic'
        : item.estimatedPages.max > flow.pageIds.length ? 'moderate-heuristic' : 'low-heuristic'
      : 'unknown-unmeasured',
    constraints: [
      ...(item?.locked ? ['Article placement lock'] : []),
      ...(section?.locked ? ['Section lock'] : []),
      ...(section?.startPageParity && section.startPageParity !== 'any' ? [`Section start parity: ${section.startPageParity}`] : []),
      ...(section?.lockedStartPage ? [`Section start page: ${section.lockedStartPage}`] : []),
    ],
    unknownMeasurements,
    humanReviewRequired: true,
  };
  if (diagnostics.length > 0 || !flow || !item) {
    return StoryContinuationPlanningResultSchema.parse({ schemaVersion: SCHEMA_VERSION, status: 'refused', sourcePlanVersion: plan.version, sourceIdmlSha256: report.sha256, alternatives: [], diagnostics, nativeLayoutVerified: false });
  }

  const rawAlternatives: Omit<StoryContinuationAlternative, 'proposalId'>[] = [
    {
      ...base, rank: 1, kind: 'preserve-existing-threading',
      proposedStructure: { kind: 'preserve-observed', hypotheticalFrameSlots: [], hypotheticalPageSlots: [] },
      budgetImpact: { pageDelta: 0, projectedTotalMaxPages: baselineTotalMaxPages, targetPageBudget, fitsHeuristicMaximum: baselineTotalMaxPages <= targetPageBudget },
      fitEvidence: flow.pageIds.length > 0 ? 'heuristic-unmeasured' : 'unknown', nativeVerificationRequired: false,
      rationale: `Retain the observed source thread. The planner’s ${item.estimatedPages.min}–${item.estimatedPages.max} page range against ${flow.pageIds.length || 'unknown'} observed pages yields only a heuristic risk estimate; actual composition and overset remain unknown.`,
    },
    {
      ...base, rank: 2, kind: 'review-required-continuation-page',
      proposedStructure: { kind: 'hypothetical-continuation', hypotheticalFrameSlots: ['hypothetical-frame-slot-1'], hypotheticalPageSlots: ['hypothetical-page-slot-1'] },
      budgetImpact: { pageDelta: 1, projectedTotalMaxPages: continuationTotalMaxPages, targetPageBudget, fitsHeuristicMaximum: continuationTotalMaxPages <= targetPageBudget },
      fitEvidence: 'requires-native-verification', nativeVerificationRequired: true,
      rationale: `One hypothetical page slot against the planner’s ${item.estimatedPages.min}–${item.estimatedPages.max} page estimate may provide additional structure; an editor selects its archetype and InDesign must verify actual reflow.`,
    },
  ];
  const alternatives: StoryContinuationAlternative[] = [];
  for (const candidate of rawAlternatives) {
    const canonical = canonicalizeIssueCompositionProposal(candidate);
    const proposalId = await digestIssueCompositionProposal(JSON.parse(canonical));
    alternatives.push(StoryContinuationAlternativeSchema.parse({ ...candidate, proposalId }));
  }
  return StoryContinuationPlanningResultSchema.parse({ schemaVersion: SCHEMA_VERSION, status: 'proposed', sourcePlanVersion: plan.version, sourceIdmlSha256: report.sha256, alternatives, diagnostics, nativeLayoutVerified: false });
}
